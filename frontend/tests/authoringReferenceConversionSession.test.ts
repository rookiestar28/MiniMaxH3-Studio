import { describe, expect, it, vi } from "vitest";
import compositionFixture from "../../tests/fixtures/m25_10_composition_contract_v1.json";

import {
  decodeTimelineHistoryProjection,
  type TimelineHistoryProjection,
} from "../src/contracts/authoringWorkbenchCodec";
import { decodeReferenceConversionStatus } from "../src/contracts/referenceConversionCodec";
import { AuthoringClientError } from "../src/host/authoringActions";
import { createAuthoringSession } from "../src/host/authoringSession";
import { ReferenceConversionClientError } from "../src/host/authoringActions";
import { createNleWorkspaceSession } from "../src/lifecycle/nleWorkspaceSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { projectionFixture, projectionWire } from "./support/authoringFixture";

// The job reads its status for the first time one real poll (REFERENCE_CONVERSION_POLL_MS,
// 1,000 ms) after it starts, and 1,000 ms is also the default bound of vi.waitFor. A wait for
// something that first read sets needs a longer bound, or it times out on a loaded host.
const PAST_FIRST_POLL = { timeout: 5_000 };

function history(): TimelineHistoryProjection {
  return decodeTimelineHistoryProjection({
    schema: "h3.context.timeline_history_projection.v1",
    workspace_handle: compositionFixture.snapshot.workspace_handle,
    snapshot: compositionFixture.snapshot,
    selection: [],
    undo_cursor: null,
    redo_cursor: null,
    rejection: null,
  });
}

const JOB = `arc_${"A".repeat(22)}`;
// The fixtures' workspace handle is not a real handle shape. The client double is not the real
// client, which compares handles, so the status carries a conforming one.
const STATUS_WORKSPACE = `authoring-${"c".repeat(32)}`;

function wire(_workspace: string, over: Record<string, unknown> = {}) {
  return decodeReferenceConversionStatus({
    schema: "h3.authoring.reference_conversion_status.v1",
    job_handle: JOB,
    workspace_handle: STATUS_WORKSPACE,
    state: "running",
    progress_bp: 3000,
    sources_done: 0,
    sources_total: 1,
    code: null,
    ...over,
  });
}

const REFUSED = (refusal: string) =>
  new AuthoringClientError("action_rejected", 422, refusal);
const REQUIRED = () => REFUSED("reference_conversion_required");

/** The read after a job: the backend listed one reference, so the reference revision moved. */
function reread() {
  const reference = projectionWire().reference as Record<string, unknown>;
  return {
    status: 200 as const,
    projection: projectionFixture({
      workspace_handle: history().workspaceHandle,
      reference: { ...reference, revision: 5 },
    }),
  };
}

const actionsOf = (send: ReturnType<typeof vi.fn>) =>
  send.mock.calls.map((call) => call[1]);

function subject(
  send: ReturnType<typeof vi.fn>,
  referenceConversionClient?: Record<string, unknown>,
) {
  const accepted = history();
  const projection = projectionFixture({
    workspace_handle: accepted.workspaceHandle,
  });
  const session = createShellSession();
  session.authoringState = { status: "ready", projection };
  const renders: string[] = [];
  const runtime = {
    session,
    deps: {
      authoringActions: { send },
      ...(referenceConversionClient === undefined
        ? {}
        : { referenceConversionClient }),
    },
    actions: {
      renderCurrent: vi.fn(() => {
        renders.push(JSON.stringify(session.authoringState.status));
      }),
      runAuthoringIntent: (intent: unknown) =>
        controller.runAuthoringIntent(intent as never),
    },
  } as unknown as ShellRuntime;
  const controller = createAuthoringSession(runtime);
  return { controller, session, projection, accepted, runtime };
}

describe("reference video conversion inside initialization", () => {
  it("converts through the job, then initializes once more with a new request id", async () => {
    const accepted = history();
    const after = reread();
    const send = vi
      .fn()
      .mockRejectedValueOnce(REQUIRED())
      .mockResolvedValueOnce(after)
      .mockResolvedValueOnce({ status: 200 as const, history: accepted });
    const workspace = accepted.workspaceHandle;
    const client = {
      create: vi.fn(async () =>
        wire(workspace, { state: "queued", progress_bp: 0 }),
      ),
      status: vi.fn(async () =>
        wire(workspace, {
          state: "succeeded",
          progress_bp: 10000,
          sources_done: 1,
        }),
      ),
      cancel: vi.fn(),
    };
    const { controller, session } = subject(send, client);
    await controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    expect(client.create).toHaveBeenCalledTimes(1);
    const ids = send.mock.calls.map((call) => call[0]);
    expect(new Set(ids).size).toBe(3);
    expect(actionsOf(send)).toEqual([
      "initialize_timeline_history",
      "read_projection",
      "initialize_timeline_history",
    ]);
    // The second initialization is computed from what the backend holds now.
    expect(send.mock.calls[2]?.[2]).toMatchObject({
      expected_reference_revision: 5,
    });
    expect(session.authoringState).toMatchObject({
      status: "ready",
      projection: after.projection,
      timelineHistory: accepted,
    });
    expect(session.stopReferenceConversion).toBeNull();
  });

  // One file that can never be used must not take the editor away: the job lists it.
  it.each([
    "reference_codec_unsupported",
    "reference_colour_unsupported",
    "reference_container_unsupported",
    "reference_conversion_failed",
    "reference_copy_too_large",
    "reference_too_long",
    "video_facts_unavailable",
    "video_facts_unsupported",
  ])("runs the job when initialization answers %s", async (refusal) => {
    const accepted = history();
    const send = vi
      .fn()
      .mockRejectedValueOnce(REFUSED(refusal))
      .mockResolvedValueOnce(reread())
      .mockResolvedValueOnce({ status: 200 as const, history: accepted });
    const client = {
      create: vi.fn(async () =>
        wire(accepted.workspaceHandle, {
          state: "succeeded",
          progress_bp: 10000,
          sources_done: 1,
        }),
      ),
      status: vi.fn(async () =>
        wire(accepted.workspaceHandle, {
          state: "succeeded",
          progress_bp: 10000,
          sources_done: 1,
        }),
      ),
      cancel: vi.fn(),
    };
    const { controller, session } = subject(send, client);
    await controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    expect(client.create).toHaveBeenCalledTimes(1);
    expect(session.authoringState).toMatchObject({
      status: "ready",
      timelineHistory: accepted,
    });
  });

  it("keeps the held projection when the read after a job fails", async () => {
    const accepted = history();
    const send = vi
      .fn()
      .mockRejectedValueOnce(REQUIRED())
      .mockRejectedValueOnce(new AuthoringClientError("internal_failure", 500))
      .mockResolvedValueOnce({ status: 200 as const, history: accepted });
    const client = {
      create: vi.fn(async () =>
        wire(accepted.workspaceHandle, { state: "queued", progress_bp: 0 }),
      ),
      status: vi.fn(async () =>
        wire(accepted.workspaceHandle, {
          state: "succeeded",
          progress_bp: 10000,
          sources_done: 1,
        }),
      ),
      cancel: vi.fn(),
    };
    const { controller, session, projection } = subject(send, client);
    await controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    expect(session.authoringState).toMatchObject({
      status: "ready",
      projection,
    });
  });

  it("shows progress as a pending state that no other command can pass", async () => {
    const accepted = history();
    const workspace = accepted.workspaceHandle;
    const send = vi
      .fn()
      .mockRejectedValueOnce(REQUIRED())
      .mockResolvedValueOnce(reread())
      .mockResolvedValueOnce({ status: 200 as const, history: accepted });
    let release: (() => void) | undefined;
    const client = {
      create: vi.fn(async () => wire(workspace, { progress_bp: 4200 })),
      status: vi.fn(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve(
                wire(workspace, {
                  state: "succeeded",
                  progress_bp: 10000,
                  sources_done: 1,
                }),
              );
          }),
      ),
      cancel: vi.fn(),
    };
    const { controller, session } = subject(send, client);
    const running = controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    await vi.waitFor(() =>
      expect(session.authoringState).toMatchObject({
        status: "pending",
        preparing: { progressBp: 4200, sourcesTotal: 1, cancelling: false },
      }),
    );
    // One in flight: a second initialization is ignored while the job runs.
    await controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    expect(send).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(release).toBeDefined(), PAST_FIRST_POLL);
    release?.();
    await running;
    expect(session.authoringState.status).toBe("ready");
  });

  it("returns to the previous ready state when the user cancels, without a second initialization", async () => {
    const accepted = history();
    const workspace = accepted.workspaceHandle;
    const after = reread();
    const send = vi
      .fn()
      .mockRejectedValueOnce(REQUIRED())
      .mockResolvedValueOnce(after);
    let answer: ((v: unknown) => void) | undefined;
    const client = {
      create: vi.fn(async () => wire(workspace)),
      status: vi.fn(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      ),
      cancel: vi.fn(async () => wire(workspace, { state: "cancelled" })),
    };
    const { controller, session } = subject(send, client);
    const running = controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    await vi.waitFor(() =>
      expect(session.authoringState).toMatchObject({
        status: "pending",
        preparing: { cancelling: false },
      }),
    );
    await controller.runAuthoringIntent({
      action: "cancel_reference_conversion",
    });
    expect(session.authoringState).toMatchObject({
      status: "pending",
      preparing: { cancelling: true },
    });
    await vi.waitFor(() => expect(answer).toBeDefined(), PAST_FIRST_POLL);
    answer?.(wire(workspace, { state: "cancelled" }));
    await running;
    expect(client.cancel).toHaveBeenCalledTimes(1);
    expect(actionsOf(send)).toEqual([
      "initialize_timeline_history",
      "read_projection",
    ]);
    // The job may have listed a file before the cancel, so the editor shows the read one.
    expect(session.authoringState).toMatchObject({
      status: "ready",
      projection: after.projection,
    });
    expect(session.authoringState).not.toHaveProperty("preparing");
  });

  it("shows a failed job as the refusal of its closed code", async () => {
    const accepted = history();
    const workspace = accepted.workspaceHandle;
    const after = reread();
    const send = vi
      .fn()
      .mockRejectedValueOnce(REQUIRED())
      .mockResolvedValueOnce(after);
    const client = {
      create: vi.fn(async () =>
        wire(workspace, { state: "queued", progress_bp: 0 }),
      ),
      status: vi.fn(async () =>
        wire(workspace, {
          state: "failed",
          progress_bp: 200,
          code: "reference_too_long",
        }),
      ),
      cancel: vi.fn(),
    };
    const { controller, session } = subject(send, client);
    await controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    expect(actionsOf(send)).toEqual([
      "initialize_timeline_history",
      "read_projection",
    ]);
    expect(session.authoringState).toMatchObject({
      status: "error",
      refusal: "reference_too_long",
      projection: after.projection,
    });
  });

  it("shows the refusal as it is when the host has no conversion client", async () => {
    const send = vi.fn().mockRejectedValueOnce(REQUIRED());
    const { controller, session } = subject(send);
    await controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(session.authoringState).toMatchObject({
      status: "error",
      refusal: "reference_conversion_required",
    });
  });

  it("shows a busy conversion service as a retry, not as a lost workspace", async () => {
    const send = vi.fn().mockRejectedValueOnce(REQUIRED());
    const client = {
      create: vi.fn(async () => {
        throw new ReferenceConversionClientError("resource_limit", 429);
      }),
      status: vi.fn(),
      cancel: vi.fn(),
    };
    const { controller, session } = subject(send, client);
    await controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    expect(session.authoringState).toMatchObject({
      status: "error",
      refusal: "adapter_unavailable",
    });
  });

  it("stops the poll and cancels the job when the view is destroyed", async () => {
    const accepted = history();
    const workspace = accepted.workspaceHandle;
    const send = vi.fn().mockRejectedValueOnce(REQUIRED());
    const client = {
      create: vi.fn(async () => wire(workspace)),
      status: vi.fn(() => new Promise(() => undefined)),
      cancel: vi.fn(async () => wire(workspace, { state: "cancelled" })),
    };
    const { controller, session, runtime } = subject(send, client);
    const nle = createNleWorkspaceSession(runtime);
    const running = controller.runAuthoringIntent({
      action: "initialize_timeline_history",
    });
    await vi.waitFor(() =>
      expect(session.stopReferenceConversion).not.toBeNull(),
    );
    nle.nleDisposeOverlay();
    await running;
    expect(client.cancel).toHaveBeenCalledTimes(1);
    expect(session.stopReferenceConversion).toBeNull();
  });

  it("destroys a view with no conversion, import or planning step running without throwing", () => {
    const send = vi.fn();
    const client = { create: vi.fn(), status: vi.fn(), cancel: vi.fn() };
    const { session, runtime } = subject(send, client);
    const nle = createNleWorkspaceSession(runtime);
    expect(session.stopReferenceConversion).toBeNull();
    expect(() => nle.nleDisposeOverlay()).not.toThrow();
    expect(session.stopReferenceConversion).toBeNull();
    expect(client.cancel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
