// a real media runtime session over a scripted status client, for tests that must see what
// a surface makes the session do rather than what a hand-written binding is told.

import { vi } from "vitest";

import wireFixture from "../fixtures/media_runtime_wire_v4.json";
import {
  decodeMediaRuntimeStatus,
  type MediaRuntimeStatus,
} from "../../src/contracts/mediaRuntimeCodec";
import { createMediaRuntimeSession } from "../../src/lifecycle/mediaRuntimeSession";
import {
  createShellSession,
  type ShellRuntime,
} from "../../src/lifecycle/shellSession";

type Raw = { features: Record<string, unknown> };

function sample(mutate?: (raw: Raw) => void): MediaRuntimeStatus {
  const raw = JSON.parse(
    JSON.stringify(wireFixture.samples.status_override),
  ) as Raw;
  mutate?.(raw);
  return decodeMediaRuntimeStatus(raw);
}

export const readyStatus = (): MediaRuntimeStatus => sample();

export const activatingStatus = (): MediaRuntimeStatus =>
  sample((raw) => {
    for (const feature of Object.keys(raw.features))
      raw.features[feature] = { state: "unavailable", reason: "activating" };
  });

/** Status reads answer the scripted statuses in order; the last one repeats. */
export function liveMedia(statuses: readonly MediaRuntimeStatus[]) {
  const queue = [...statuses];
  const session = createShellSession();
  const client = {
    readStatus: vi.fn(async () => ({
      ok: true,
      status: queue.length > 1 ? queue.shift()! : queue[0]!,
    })),
    send: vi.fn(),
  };
  const actions = {
    renderCurrent: vi.fn(),
    nleReadRenderCapability: vi.fn(),
    runProductionIntent: vi.fn(async () => undefined),
  };
  const media = createMediaRuntimeSession({
    session,
    deps: { mediaRuntimeClient: client },
    actions,
  } as unknown as ShellRuntime);
  return { session, client, actions, media };
}
