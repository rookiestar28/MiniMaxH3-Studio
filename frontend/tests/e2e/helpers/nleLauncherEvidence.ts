type ProbePhase = "after-navigation" | "click-failure";
type Observation =
  | { outcome: "sampled"; sample: LauncherSample }
  | { outcome: "timed-out" | "unavailable"; sample: null };

const SAMPLE_TIMEOUT_MS = 1_000;

export type LauncherSample = {
  accessibleCount: number;
  entryCount: number;
  visible: boolean | null;
  enabled: boolean | null;
  centreReceivesPointer: boolean | null;
  bootstrapCompletedMs: number | null;
  schemaCompletedMs: number | null;
  pageErrorClasses: readonly string[];
};

export function launcherErrorClass(name: string): string {
  switch (name) {
    case "Error":
    case "TypeError":
    case "RangeError":
    case "ReferenceError":
    case "SyntaxError":
    case "AbortError":
      return name;
    default:
      return "Other";
  }
}

async function capture(
  phase: ProbePhase,
  collect: () => Promise<LauncherSample>,
  record: (phase: ProbePhase, observation: Observation) => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<Observation>((resolve) => {
      timer = setTimeout(
        () => resolve({ outcome: "timed-out", sample: null }),
        SAMPLE_TIMEOUT_MS,
      );
    });
    const collected = Promise.resolve()
      .then(collect)
      .then<Observation, Observation>(
        (sample) => ({ outcome: "sampled", sample }),
        () => ({ outcome: "unavailable", sample: null }),
      );
    record(phase, await Promise.race([collected, deadline]));
  } catch {
    // A diagnostic or output failure must not change the browser test outcome.
  } finally {
    clearTimeout(timer);
  }
}

export function observeLauncherClick(
  click: () => Promise<void>,
  collect: () => Promise<LauncherSample>,
  record: (phase: ProbePhase, observation: Observation) => void,
) {
  let clickUnfinished = false;
  let failureRecorded = false;
  return {
    async click() {
      // Keep the observation off the action path so a slow page cannot delay the click.
      clickUnfinished = true;
      const action = click();
      void capture("after-navigation", collect, record);
      await action;
      clickUnfinished = false;
    },
    async recordFailure() {
      if (!clickUnfinished || failureRecorded) return;
      failureRecorded = true;
      await capture("click-failure", collect, record);
    },
  };
}
