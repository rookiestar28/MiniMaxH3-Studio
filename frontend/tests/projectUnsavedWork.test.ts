// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProjectPersistenceSession } from "../src/lifecycle/projectPersistenceSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import {
  decodeProjectReply,
  type ProjectOpened,
} from "../src/contracts/projectDocumentCodec";
import { decodeRecoveryStatus } from "../src/contracts/projectRecoveryCodec";
import { decodeAuthoringProjection } from "../src/contracts/authoringWorkbenchCodec";
import { sidebarCatalog } from "../src/i18n/catalog";
import { importV2ResponseWire } from "./support/productionAuthoringImportFixture";

const planning = {
  intent: "Synthetic draft",
  script: "",
  target_seconds: 8,
  policy: "auto_storyboard" as const,
  shots: [],
};
const document = {
  format: "h3proj",
  schema_version: 1,
  title: "Synthetic",
  planning,
  production: { segments: [], selection: [] },
  editor: null,
  media: [],
};
function opened(): ProjectOpened {
  const value = importV2ResponseWire();
  const authoring = value.history_projection.authoring;
  const projection = decodeAuthoringProjection(value.authoring_projection);
  return decodeProjectReply(
    {
      schema: "h3.context.project_document.response.v1",
      production: null,
      owner: {
        production_handle: "pw_synthetic",
        production_id: authoring.project_id,
        production_revision: 1,
        production_fingerprint: "sha256:" + "a".repeat(64),
        authoring_handle: authoring.workspace_handle,
        reference_revision: projection.reference.revision,
        legacy_timeline_revision: projection.timeline.revision,
        workspace_revision: authoring.workspace_revision,
        timeline_revision: authoring.timeline_revision,
        authoring_fingerprint: authoring.authoring_fingerprint,
      },
      authoring: value.authoring_projection,
      history: value.history_projection,
      planning,
      title: "Synthetic",
      missing_media: [],
    },
    "open",
  ) as ProjectOpened;
}

let live: ReturnType<typeof fixture> | undefined;
function fixture() {
  const session = createShellSession();
  session.container = window.document.createElement("div");
  const writes: Record<string, unknown>[] = [];
  const recovery = {
    send: vi.fn(async (action: Record<string, unknown>) => {
      if (action.intent === "watch") writes.push(action);
      return decodeRecoveryStatus({
        schema: "h3.context.project_recovery.status.v1",
        supported: true,
        enabled: true,
        include_video: false,
        revision: 1,
        charged_bytes: 0,
        records: [],
        writer_active: true,
        current:
          writes.length === 0 || action.intent === "detach"
            ? null
            : {
                project_id: "project_" + "a".repeat(32),
                generation: writes.length,
                saved_generation: writes.length,
                saved_revision: 1,
                saved_at_ms: 1,
                saved_owner: writes.at(-1)!.owner,
                state: "saved",
                reason: null,
              },
      });
    }),
    restore: vi.fn(),
  };
  const added = vi.spyOn(window, "addEventListener");
  const removed = vi.spyOn(window, "removeEventListener");
  const actions: Record<string, unknown> = {
    closeProductionMediaPreview: vi.fn(),
    nleSyncOwnerRenewal: vi.fn(),
  };
  const shared = createProjectPersistenceSession({
    session,
    deps: {
      projectDocumentClient: {
        open: vi.fn(async () => opened()),
        export: vi.fn(async () => ({ owner: null, document })),
        relink: vi.fn(),
        discard: vi.fn(),
      },
      projectRecoveryClient: recovery,
    },
    actions,
  } as unknown as ShellRuntime);
  // The shell renders after every state change, and each render observes.
  const render = () => shared.projectRecoveryObserve();
  actions.renderCurrent = vi.fn(render);
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(300);
  };
  const listening = () =>
    added.mock.calls.filter(([type]) => type === "beforeunload").length -
    removed.mock.calls.filter(([type]) => type === "beforeunload").length;
  const asksBeforeLeaving = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return {
    session,
    shared,
    writes,
    render,
    settle,
    listening,
    asksBeforeLeaving,
    file: () => shared.projectFileBinding()!,
    open: () =>
      shared.projectFileBinding()!.open({ size: 2, text: async () => "{}" }),
    type(intent: string) {
      session.appModeDraft = { ...session.appModeDraft, userIntent: intent };
      render();
    },
  };
}
function start() {
  vi.useFakeTimers();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  URL.createObjectURL = vi.fn(() => "blob:synthetic");
  URL.revokeObjectURL = vi.fn();
  live = fixture();
  return live;
}
afterEach(() => {
  live?.shared.projectRecoveryDispose();
  live = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("leave prompt for browser-only work", () => {
  it("is absent for a pristine page and for any seeded intent", () => {
    const page = start();
    page.render();
    for (const copy of Object.values(sidebarCatalog))
      page.type(copy.intentSeed);
    expect(page.listening()).toBe(0);
    expect(page.asksBeforeLeaving()).toBe(false);
  });
  it("is present only while something typed is not in a saved file", async () => {
    const page = start();
    page.render();
    page.file().setTitle("Synthetic title");
    expect(page.listening()).toBe(1);
    expect(page.asksBeforeLeaving()).toBe(true);
    // A started download counts as saved for the prompt, not for the file state.
    await page.file().save();
    expect(page.listening()).toBe(0);
    expect(page.file().state.dirty).toBe(true);
    page.type("Synthetic typed intent");
    expect(page.asksBeforeLeaving()).toBe(true);
    await page.file().save(async () => ({
      createWritable: async () => ({
        write: async () => undefined,
        close: async () => undefined,
      }),
    }));
    expect(page.listening()).toBe(0);
    page.type("Synthetic later intent");
    expect(page.listening()).toBe(1);
  });
  it("stays when the picker is cancelled", async () => {
    const page = start();
    page.type("Synthetic typed intent");
    await page
      .file()
      .save(() => Promise.reject(new DOMException("", "AbortError")));
    expect(page.asksBeforeLeaving()).toBe(true);
  });
  it("covers a reviewed-prompt edit only while it differs from the projection", () => {
    const page = start();
    const projection = {
      workspace_id: "synthetic",
      report_revision: 1,
      report_fingerprint: "report",
      prompt_fingerprint: "prompt",
      prompt_text: "Synthetic prompt",
    };
    page.session.workspaceState = {
      status: "ready",
      projection,
    } as unknown as typeof page.session.workspaceState;
    const draft = {
      authority: "synthetic:1:report:prompt",
      activeStage: "audit" as const,
      promptText: projection.prompt_text,
      reason: "",
    };
    page.session.workspaceDraft = draft;
    page.render();
    expect(page.listening()).toBe(0);
    page.session.workspaceDraft = { ...draft, promptText: "Synthetic edit" };
    page.render();
    expect(page.asksBeforeLeaving()).toBe(true);
    page.session.workspaceDraft = draft;
    page.render();
    expect(page.listening()).toBe(0);
  });
  it("is cleared by an open and removed with the extension", async () => {
    const page = start();
    page.type("Synthetic typed intent");
    // The first status read is still in flight until the timers run; Open waits for none.
    await page.settle();
    await page.open();
    expect(page.file().state.status).toBe("opened");
    expect(page.listening()).toBe(0);
    page.type("Synthetic later intent");
    expect(page.listening()).toBe(1);
    page.shared.projectRecoveryDispose();
    expect(page.listening()).toBe(0);
    expect(page.asksBeforeLeaving()).toBe(false);
  });
});

describe("recovery is not written by opening", () => {
  it("writes nothing for a load, an open, a leave or a second open", async () => {
    const page = start();
    page.render();
    await page.settle();
    page.shared.projectRecoveryLeave();
    await page.settle();
    expect(page.writes).toEqual([]);
    page.render();
    await page.open();
    await page.settle();
    expect(page.writes).toEqual([]);
    page.shared.projectRecoveryLeave();
    await page.settle();
    expect(page.writes).toEqual([]);
    page.render();
    await page.open();
    await page.settle();
    expect(page.file().state.status).toBe("opened");
    expect(page.writes).toEqual([]);
  });
  it("writes exactly one record for one edit after an open", async () => {
    const page = start();
    page.render();
    await page.settle();
    await page.open();
    await page.settle();
    page.type("Synthetic edit after open");
    await page.settle();
    page.render();
    await page.settle();
    expect(page.writes).toHaveLength(1);
  });
});
