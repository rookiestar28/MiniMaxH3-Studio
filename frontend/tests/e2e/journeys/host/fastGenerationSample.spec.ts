import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { Request, Route } from "@playwright/test";

import {
  decodeGenerationProfile,
  familyProfileForTaskMode,
} from "../../../../src/contracts/generationProfileCodec";
import { expect, test } from "../../host/fixture";
import {
  assertCandidateBundleInjection,
  awaitHostExecution,
  candidateBackendMode,
  candidateBundle,
  candidateInjectionCount,
  hostUrl,
  instrumentHostGraphLoads,
  openH3AppModeTab,
  repositoryRoot,
  reportedArtifactNames,
  sampleProgress,
  supportedHostQueueCounts,
  waitForH3Registration,
  waitForHostGraphSettled,
  watchHostExecution,
} from "../../host/environment";
import {
  classifyFastGenerationOutcome,
  FAST_GENERATION_ROW,
  FAST_GENERATION_SCHEMA,
  FAST_GENERATION_STEPS,
  isGenerationPrompt,
  stepsWithinOwnerCap,
  type FastGenerationLineMode,
} from "../../host/fastGenerationHost";
import { projectOwnedPath } from "../../host/projectOwnedPath";
import {
  OFFICIAL_TURBO_BASENAMES,
  visualAccelerationFields,
  visualAccelerationHoldsAt,
  type VisualAccelerationFields,
} from "../../host/visualReferenceSequence";

const LINE = "[data-h3-fast-generation]:not([data-h3-fast-generation-notice])";
const NOTICE = "[data-h3-fast-generation-notice]";
const SUBMIT = '[data-h3-focus-key="app-submit"]';
const INTENT = "A red kite crosses the sky while the camera follows its arc.";
// A short clip: the row proves what the product asks the host to run, not the length of the clip.
const DURATION_SECONDS = "5";

// H1. One explicitly authorized supplied-host row per run, driven only through the public Sidebar. The
// only observers are page request and response listeners, the host's own execution events and closed
// attributes of the Sidebar; nothing is read from the host process or its files.
test(`fast generation ${FAST_GENERATION_ROW} runs one single clip on the supplied host`, async ({
  page,
  context,
}) => {
  test.skip(
    process.env.H3_CONTEXT_FAST_GENERATION_ROW !== FAST_GENERATION_ROW,
    "one explicitly authorized supplied-host row is required",
  );
  test.setTimeout(60 * 60_000);
  if (!hostUrl || !candidateBundle || candidateBackendMode !== "exact")
    throw new Error(
      "the exact installed candidate and supplied host are required",
    );
  const evidenceValue = process.env.H3_CONTEXT_FAST_GENERATION_EVIDENCE;
  if (!evidenceValue) throw new Error("an owned evidence path is required");
  const phase = process.env.H3_CONTEXT_FAST_GENERATION_PHASE;
  if (phase !== "prepare" && phase !== "generate")
    throw new Error("explicit prepare or generate phase is required");
  const evidence = projectOwnedPath(repositoryRoot, evidenceValue);
  await mkdir(evidence, { recursive: true });

  const observation: Record<string, unknown> = {
    schema: FAST_GENERATION_SCHEMA,
    row: FAST_GENERATION_ROW,
    phase,
  };
  // The single clip's family is the image family, whose turbo files differ from the reference family's.
  const accepted = OFFICIAL_TURBO_BASENAMES.image_to_video;
  let line: FastGenerationLineMode = "absent";
  let captureGap = false;
  let accelerationRefused = false;
  let primaryFailed = false;
  let presses = 0;
  let generationAccepted = 0;
  let artifacts = 0;
  let executionErrors = 0;
  let started = 0;
  let finished = 0;
  const acceleration: VisualAccelerationFields[] = [];
  const sentGeneration = new WeakSet<Request>();

  page.on("request", (request) => {
    if (
      request.method() !== "POST" ||
      !new URL(request.url()).pathname.endsWith("/prompt")
    )
      return;
    let prompt: unknown;
    try {
      prompt = request.postDataJSON()?.prompt;
    } catch {
      captureGap = true;
      return;
    }
    if (!isGenerationPrompt(prompt)) return;
    sentGeneration.add(request);
    try {
      acceleration.push(visualAccelerationFields(prompt, accepted));
    } catch {
      // A prompt this reader cannot parse is a lost oracle, never an assumed pass.
      captureGap = true;
    }
  });
  page.on("response", (response) => {
    if (sentGeneration.has(response.request()) && response.status() === 200)
      generationAccepted += 1;
  });

  // IMPORTANT: the owner caps every supplied-host generation at 8 steps. A queue request that carries a
  // sampler and no readable step count within that ceiling never reaches the host, however the template
  // or the product came to produce it, so a failed acceleration cannot start a 20-step job.
  const refuseSlowRun = async (route: Route) => {
    if (route.request().method() !== "POST") return route.continue();
    let prompt: unknown;
    try {
      prompt = route.request().postDataJSON()?.prompt;
    } catch {
      return route.continue();
    }
    if (!isGenerationPrompt(prompt)) return route.continue();
    let within = false;
    try {
      within = stepsWithinOwnerCap(visualAccelerationFields(prompt, accepted));
    } catch {
      within = false;
    }
    if (within) return route.continue();
    accelerationRefused = true;
    return route.abort("blockedbyclient");
  };

  expect(await supportedHostQueueCounts(page)).toEqual({
    running: 0,
    pending: 0,
  });
  const injectionCount = candidateInjectionCount(context);
  await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
  await waitForH3Registration(page);
  await assertCandidateBundleInjection(page, context, injectionCount);
  await page.route("**/prompt", refuseSlowRun);

  let container: Awaited<ReturnType<typeof openH3AppModeTab>> | undefined;
  try {
    await instrumentHostGraphLoads(page);
    await waitForHostGraphSettled(page);
    container = await openH3AppModeTab(page, "h3-context-fast-generation-t2va");
    await watchHostExecution(page);

    // The profile the Sidebar reads, decoded by the shipped decoder: the single clip's template and the
    // turbo file's closed status. Neither carries a file name or a path.
    // Informational only: the run's verdict rests on the compiled prompt, so a profile this row cannot
    // read is recorded as such and never fails a window that the product itself would have passed.
    try {
      const wire = await page.evaluate(async () => {
        const response = await fetch("/h3-context/v1/generation/profile", {
          method: "GET",
          credentials: "same-origin",
        });
        if (!response.ok) throw new Error(`profile route ${response.status}`);
        return await response.json();
      });
      const family = familyProfileForTaskMode(
        decodeGenerationProfile(wire),
        "t2va",
      );
      observation.profile =
        family === undefined
          ? null
          : {
              templateName: family.templateName,
              disposition: family.disposition,
              turboLora: family.turboLora,
            };
    } catch {
      observation.profile = "unreadable";
    }

    // The default mode is the single clip's; select it only when the form offers a choice and holds another.
    const taskMode = container.locator('[data-h3-focus-key="app-task-mode"]');
    if (
      (await taskMode.count()) === 1 &&
      (await taskMode.inputValue()) !== "t2va"
    )
      await taskMode.selectOption("t2va");
    observation.taskMode =
      (await taskMode.count()) === 1 ? await taskMode.inputValue() : "default";
    await container
      .getByRole("textbox", { name: "Any good ideas?" })
      .fill(INTENT);
    await container
      .getByRole("spinbutton", { name: "Clip duration (seconds)" })
      .fill(DURATION_SECONDS);

    // The status line the user reads before the click, in the closed attribute the Sidebar owns.
    const lineNode = container.locator(LINE);
    await expect(lineNode).toHaveCount(1, { timeout: 30_000 });
    const lineValue = await lineNode.getAttribute("data-h3-fast-generation");
    line =
      lineValue === "on" || lineValue === "off" || lineValue === "unavailable"
        ? lineValue
        : "absent";
    const noticeNode = container.locator(NOTICE);
    observation.statusLine = {
      mode: line,
      notice:
        (await noticeNode.count()) === 1
          ? await noticeNode.getAttribute("data-h3-fast-generation-notice")
          : null,
    };
    const submit = container.locator(SUBMIT);
    if (line === "on") await expect(submit).toBeEnabled({ timeout: 120_000 });
    if (phase === "prepare" || line !== "on") {
      expect(acceleration).toEqual([]);
      observation.status =
        phase === "prepare" ? "prepared_without_generation" : "not_started";
      return;
    }

    const from = (await sampleProgress(page)).submitted;
    const shellReason = async (): Promise<string> =>
      (await container!
        .locator("[data-shell-status]")
        .getAttribute("data-shell-reason")) ?? "";
    // A canvas that already holds a graph is never overwritten silently, and an empty one is prepared
    // first: either takes a second press, as a user would. At most three presses are made.
    for (presses = 1; presses <= 3; presses += 1) {
      await submit.click();
      try {
        // The host accepts the prompt and begins executing it; weights load inside that execution.
        await expect
          .poll(async () => (await sampleProgress(page, from)).started, {
            timeout: 60_000,
          })
          .toBeGreaterThan(0);
        break;
      } catch (error) {
        const prepared =
          (await container
            .getByText(
              "Canvas ready. Check its settings, then queue manually.",
              {
                exact: true,
              },
            )
            .count()) > 0;
        if (
          presses === 3 ||
          accelerationRefused ||
          !((await shellReason()) === "dirty_graph" || prepared)
        )
          throw error;
      }
    }
    const result = await awaitHostExecution(page, from, 40 * 60_000);
    executionErrors = result.errors.length;
    artifacts = reportedArtifactNames(result.outputs).length;
    expect(result.errors).toEqual([]);
    expect(artifacts).toBeGreaterThan(0);
    // Output verification must settle the shell to `projected`: a host row that stops at host facts says
    // nothing of the product's own terminal state.
    await expect(
      container.locator('[data-shell-status="projected"]'),
    ).toHaveCount(1, { timeout: 180_000 });
    expect(generationAccepted).toBe(1);
    expect(acceleration).toHaveLength(1);
    expect(
      visualAccelerationHoldsAt(acceleration[0]!, FAST_GENERATION_STEPS),
    ).toBe(true);
    observation.status = "generated";
  } catch (error) {
    primaryFailed = true;
    observation.status = "failed";
    observation.failureType = error instanceof Error ? error.name : "unknown";
    throw error;
  } finally {
    const cleanupErrors: string[] = [];
    try {
      const progress = await sampleProgress(page);
      started = progress.started;
      finished = progress.finished;
      executionErrors = Math.max(executionErrors, progress.errors.length);
      artifacts = Math.max(
        artifacts,
        reportedArtifactNames(progress.outputs).length,
      );
    } catch {
      cleanupErrors.push("execution_observation_failed");
    }
    let shellStatus: string | null = null;
    let shellReasonValue: string | null = null;
    try {
      if (container !== undefined) {
        const shell = container.locator("[data-shell-status]");
        shellStatus = await shell.getAttribute("data-shell-status");
        shellReasonValue = await shell.getAttribute("data-shell-reason");
      }
    } catch {
      cleanupErrors.push("shell_observation_failed");
    }
    let queueIdle = false;
    try {
      const queue = await supportedHostQueueCounts(page);
      observation.queue = queue;
      queueIdle = queue.running === 0 && queue.pending === 0;
    } catch {
      cleanupErrors.push("queue_observation_failed");
    }
    observation.presses = presses;
    observation.acceleration = acceleration.map((fields, index) => ({
      ordinal: index + 1,
      ...fields,
    }));
    observation.generationPromptsAccepted = generationAccepted;
    observation.accelerationRefused = accelerationRefused;
    observation.executed = {
      started,
      finished,
      errors: executionErrors,
      artifacts,
    };
    observation.shell = { status: shellStatus, reason: shellReasonValue };
    observation.cleanupErrors = cleanupErrors;
    observation.outcome = classifyFastGenerationOutcome({
      phase,
      line,
      captureGap: captureGap || cleanupErrors.length > 0,
      accelerationRefused,
      generationPrompts: generationAccepted,
      accelerationHolds:
        acceleration.length === 1 &&
        visualAccelerationHoldsAt(acceleration[0]!, FAST_GENERATION_STEPS),
      executionErrors,
      artifacts,
      shellStatus,
      queueIdle,
      primaryFailed,
    });
    await writeFile(
      resolve(evidence, "fast-generation-observation.json"),
      JSON.stringify(observation, null, 2),
      { flag: "wx" },
    );
    if (!primaryFailed)
      expect((observation.outcome as { disposition: string }).disposition).toBe(
        "PASS",
      );
  }
});
