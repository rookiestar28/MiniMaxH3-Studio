// The client state machine of one reference-video conversion: create the job, poll it at a bounded
// interval, report progress, cancel on request, and stop at once when the surface goes away. It
// owns no copy and no request id of the editor; the caller starts a new initialization afterwards.

import {
  ReferenceConversionClientError,
  type ReferenceConversionClient,
} from "../host/authoringActions";
import type { ReferenceConversionStatus } from "../contracts/referenceConversionCodec";
import type {
  AuthoringProjection,
  TimelineHistoryProjection,
  TimelineHistoryProjectionV2,
  TimelineReceipt,
  TimelineReceiptV2,
} from "../contracts/authoringWorkbenchCodec";
import type { ShellRuntime } from "./shellSession";

export type ReferenceConversionProgress = Readonly<{
  progressBp: number;
  sourcesDone: number;
  sourcesTotal: number;
}>;

export type ReferenceConversionOutcome =
  | Readonly<{ kind: "succeeded" }>
  | Readonly<{ kind: "cancelled" }>
  | Readonly<{ kind: "failed"; code: string }>;

export type ReferenceConversionRun = Readonly<{
  /** The user's Cancel: the job is cancelled and the outcome is `cancelled`. */
  cancel(): void;
  /** The surface is going away: stop polling now and cancel the job, best effort. */
  dispose(): void;
  done: Promise<ReferenceConversionOutcome>;
}>;

/** The poll interval; a constant, so a slow job cannot make the client poll faster or slower. */
export const REFERENCE_CONVERSION_POLL_MS = 1_000;
/** The server's own cap is 15 minutes; the client gives up a minute after it. */
export const REFERENCE_CONVERSION_MAX_WAIT_MS = 16 * 60 * 1_000;
const MAX_CONSECUTIVE_TRANSPORT_FAILURES = 5;

type Sleep = (milliseconds: number, signal: AbortSignal) => Promise<void>;

const defaultSleep: Sleep = (milliseconds, signal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", wake);
      resolve();
    }, milliseconds);
    const wake = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", wake, { once: true });
  });

function failureCode(error: unknown): string {
  if (error instanceof ReferenceConversionClientError) {
    // A busy or absent conversion service is a "try again", whatever the refusal was called.
    if (error.code === "runtime_unavailable" || error.code === "resource_limit")
      return "adapter_unavailable";
  }
  return "reference_conversion_failed";
}

const FINAL = new Set(["succeeded", "failed", "cancelled"]);

export function startReferenceConversion({
  client,
  workspaceHandle,
  onProgress,
  now = () => Date.now(),
  sleep = defaultSleep,
}: {
  client: ReferenceConversionClient;
  workspaceHandle: string;
  onProgress(progress: ReferenceConversionProgress): void;
  now?: () => number;
  sleep?: Sleep;
}): ReferenceConversionRun {
  const controller = new AbortController();
  let job: string | null = null;
  let cancelRequested = false;
  let disposed = false;

  const cancelOnServer = () => {
    if (job === null) return;
    // Best effort and never awaited by the poll: the next status read shows the result.
    void client.cancel(job, workspaceHandle).catch(() => undefined);
  };

  const outcome = (
    status: ReferenceConversionStatus,
  ): ReferenceConversionOutcome => {
    if (status.state === "failed")
      return {
        kind: "failed",
        code: status.code ?? "reference_conversion_failed",
      };
    // A job that finished after Cancel was pressed still reads as cancelled: the editor goes back
    // to where it was, and the copies it made stay attached for the next open.
    if (status.state === "cancelled" || cancelRequested)
      return { kind: "cancelled" };
    return { kind: "succeeded" };
  };

  const run = async (): Promise<ReferenceConversionOutcome> => {
    const started = now();
    let status: ReferenceConversionStatus;
    try {
      status = await client.create(workspaceHandle, controller.signal);
    } catch (error) {
      if (disposed) return { kind: "cancelled" };
      return { kind: "failed", code: failureCode(error) };
    }
    job = status.jobHandle;
    if (cancelRequested || disposed) cancelOnServer();
    let failures = 0;
    for (;;) {
      if (disposed) return { kind: "cancelled" };
      onProgress({
        progressBp: status.progressBp,
        sourcesDone: status.sourcesDone,
        sourcesTotal: status.sourcesTotal,
      });
      if (FINAL.has(status.state)) return outcome(status);
      if (now() - started >= REFERENCE_CONVERSION_MAX_WAIT_MS) {
        cancelOnServer();
        return { kind: "failed", code: "source_timeout" };
      }
      await sleep(REFERENCE_CONVERSION_POLL_MS, controller.signal);
      if (disposed) return { kind: "cancelled" };
      try {
        status = await client.status(job, workspaceHandle, controller.signal);
        failures = 0;
      } catch (error) {
        if (disposed) return { kind: "cancelled" };
        // A reply that never arrived says nothing about the job: try again a few times.
        if (
          error instanceof ReferenceConversionClientError &&
          error.code === "transport_failure" &&
          (failures += 1) <= MAX_CONSECUTIVE_TRANSPORT_FAILURES
        )
          continue;
        return { kind: "failed", code: failureCode(error) };
      }
    }
  };

  return Object.freeze({
    cancel() {
      if (cancelRequested || disposed) return;
      cancelRequested = true;
      cancelOnServer();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelOnServer();
      controller.abort();
    },
    done: run(),
  });
}

type RetainedTimeline = Readonly<{
  timelineHistory?: TimelineHistoryProjection;
  lastTimelineReceipt?: TimelineReceipt;
  timelineHistoryV2?: TimelineHistoryProjectionV2;
  lastTimelineReceiptV2?: TimelineReceiptV2;
}>;

/**
 * The editor session's one reference-video conversion: it shows the progress as a pending state,
 * takes the user's Cancel, and stops with the view that showed it.
 */
export function createReferenceConversionSession(ctx: ShellRuntime) {
  const { session, deps, actions } = ctx;
  // The one conversion this session can have running, with the Cancel it saw.
  let activeConversion: {
    run: ReferenceConversionRun;
    cancelling: boolean;
  } | null = null;

  /** The user's Cancel: stops the job and says so; the intent that waits on it then returns. */
  function cancelReferenceConversion(): void {
    const active = activeConversion;
    if (active === null || active.cancelling) return;
    active.cancelling = true;
    active.run.cancel();
    const current = session.authoringState;
    if (current.status === "pending" && current.preparing !== undefined) {
      session.authoringState = {
        ...current,
        preparing: { ...current.preparing, cancelling: true },
      };
      actions.renderCurrent();
    }
  }

  /** The surface is going away: stop polling now and cancel the job, best effort. */
  function disposeReferenceConversion(): void {
    const active = activeConversion;
    activeConversion = null;
    session.stopReferenceConversion = null;
    active?.run.dispose();
  }

  async function runReferenceConversion(
    handle: string,
    previous: AuthoringProjection,
    retained: RetainedTimeline,
  ): Promise<ReferenceConversionOutcome> {
    const client = deps.referenceConversionClient;
    if (client === undefined)
      return { kind: "failed", code: "adapter_unavailable" };
    const show = (
      progressBp: number,
      sourcesDone: number,
      sourcesTotal: number,
      cancelling: boolean,
    ) => {
      const current = session.authoringState;
      // A release, a reload or a second workspace owns the surface now: show nothing of this job.
      if (
        current.status !== "pending" ||
        current.projection.workspaceHandle !== handle
      )
        return;
      session.authoringState = {
        status: "pending",
        projection: previous,
        ...retained,
        preparing: { progressBp, sourcesDone, sourcesTotal, cancelling },
      };
      actions.renderCurrent();
    };
    show(0, 0, 0, false);
    const run = startReferenceConversion({
      client,
      workspaceHandle: handle,
      onProgress: (progress) =>
        show(
          progress.progressBp,
          progress.sourcesDone,
          progress.sourcesTotal,
          activeConversion?.cancelling ?? false,
        ),
    });
    activeConversion = { run, cancelling: false };
    session.stopReferenceConversion = disposeReferenceConversion;
    try {
      return await run.done;
    } finally {
      if (activeConversion?.run === run) {
        activeConversion = null;
        session.stopReferenceConversion = null;
      }
    }
  }

  return Object.freeze({
    run: runReferenceConversion,
    cancel: cancelReferenceConversion,
  });
}
