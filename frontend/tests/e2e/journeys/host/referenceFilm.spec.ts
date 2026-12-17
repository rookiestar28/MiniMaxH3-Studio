import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import {
  decodeProductionPlanningResponse,
  type PlanningProjection,
} from "../../../../src/contracts/productionPlanningCodec";
import {
  decodeProductionWorkbenchProjection,
  encodeProductionAction,
  type ProductionWorkbenchProjection,
} from "../../../../src/contracts/productionWorkbenchCodec";
import { MANAGED_SEQUENCE_ROUTE } from "../../../../src/host/managedSequenceClient";
import { refreshProductionAssembly } from "../../helpers/productionAssembly";
import {
  assemblyBlocker,
  assemblyOffer,
  bootstrapPublished,
  childExecutionError,
  childPublication,
  continuityProblems,
  isSequenceStopState,
  sequenceStopMessage,
  type QueuedNode,
} from "../../host/continuousSequenceChecks";
import {
  censusVerdict,
  childSeedProblems,
  classifyQueued,
  compiledSummaryProblem,
  contentChecked,
  filmPlan,
  graphCounts,
  ownedCounts,
  REDACTIONS,
  referenceChildProblems,
  referenceExecutionProblems,
  sha256Prefixed as sha,
  summarizeReferenceChild,
} from "../../host/referenceFilmChecks";
import {
  assertCandidateBundleInjection,
  candidateBackendMode,
  candidateBundle,
  candidateInjectionCount,
  hostUrl,
  openH3AppModeTab,
  repositoryRoot,
  supportedHostQueueCounts,
  waitForH3Registration,
  waitForHostGraphSettled,
} from "../../host/environment";
import { expect, test, type Page } from "../../host/fixture";
import {
  ensureM2508CapturedWorkflowAuthority,
  materializeM2508VisiblePromptInCapturedWorkflow,
  type M2508Prompt,
} from "../../host/m25_08Bootstrap";
import { normalizeM2508HostApiPath } from "../../host/m25_08RequestClassification";
import { post } from "../../host/productionRuntimeRow";
import { projectOwnedPath } from "../../host/projectOwnedPath";
import type { VisualSequenceRow } from "../../host/visualReferenceSequence";
import {
  loadVisualSources,
  prepareVisualCanvas,
  runVisualContext,
} from "../../host/visualReferenceSequencePage";

// One text-only long film on the reference route, through the product's own UI on a supplied host:
// the model files chosen in Settings > Models, a storyboard typed into the planning section, the
// product's planner choosing the partition and the joins, the product making the film's reference
// picture (the card) when the plan is approved, the product's queue path running each child on that
// card, and the product's assembly. Nothing here seeds a plan, writes a member or posts a
// generation graph itself; the one graph it posts is the model-free Context bootstrap.
//
// One film per run. The opt-in variables name the film, its fixture, the model-file choices and the
// owned evidence folder, so an ordinary host run never touches a supplied host. The blind
// disposition at every boundary is the acceptance; this record is the run's content-free evidence
// (the plan's A11 and A6).
//
// A film that carries a user reference (a Load Image and a Load Video on the original workflow) is
// not run here: the journey refuses its fixture until that row is built.

const PRODUCTION_ROUTE = "/h3-context/v1/production/action";
const PLANNING_ROUTE = "/h3-context/v1/production/planning/action";

/** The model-file choices of one run: slot -> file name, plus the Lightning steps of each LoRA slot. */
type ModelChoices = Readonly<{
  files: Readonly<Record<string, string>>;
  steps: Readonly<Record<string, number>>;
}>;

function modelChoices(value: unknown): ModelChoices | null {
  const record = value as Record<string, unknown> | null;
  if (record === null || typeof record !== "object") return null;
  const { files, steps } = record as {
    files?: Record<string, unknown>;
    steps?: Record<string, unknown>;
  };
  const slots = [
    "video_unet",
    "image_turbo_lora",
    "reference_unet",
    "reference_turbo_lora",
    "text_encoder",
    "video_vae",
    "audio_vae",
  ];
  if (files === undefined || typeof files !== "object" || files === null)
    return null;
  for (const [slot, name] of Object.entries(files))
    if (!slots.includes(slot) || typeof name !== "string" || name === "")
      return null;
  for (const [slot, count] of Object.entries(steps ?? {}))
    if (!slots.includes(slot) || !Number.isSafeInteger(count)) return null;
  return {
    files: files as Record<string, string>,
    steps: (steps ?? {}) as Record<string, number>,
  };
}

async function bootstrapTextContext(page: Page, shotText: string) {
  const fixture = JSON.parse(
    await readFile(
      resolve(repositoryRoot, "workflows/m15_03_product_shell_base.json"),
      "utf8",
    ),
  );
  const prompt: Record<string, QueuedNode> = structuredClone(fixture.prompt);
  delete prompt["7"];
  prompt["1"]!.inputs = {
    task_mode: "t2va",
    duration_seconds: 5,
    user_intent: shotText,
  };
  for (const node of Object.values(prompt))
    if (!node.class_type.startsWith("comfyui_h3_context.H3Context."))
      throw new Error(
        "model-free Context bootstrap contains an execution node",
      );
  await page.evaluate(materializeM2508VisiblePromptInCapturedWorkflow, {
    ...prompt,
    "7": fixture.prompt["7"],
  } satisfies M2508Prompt);
  await page.evaluate(ensureM2508CapturedWorkflowAuthority);
  await waitForHostGraphSettled(page);
  const promptId = await page.evaluate(async (prompt) => {
    const runtime = window as unknown as {
      comfyAPI: { api: { api: { clientId: string } } };
    };
    const response = await fetch("/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt,
        client_id: runtime.comfyAPI.api.api.clientId,
      }),
    });
    if (response.status !== 200)
      throw new Error(`Context bootstrap refused: ${response.status}`);
    return String((await response.json()).prompt_id);
  }, prompt);
  await expect
    .poll(
      async () => {
        const response = await page.request.get(
          new URL(`/history/${encodeURIComponent(promptId)}`, hostUrl).href,
        );
        expect(response.status()).toBe(200);
        return bootstrapPublished((await response.json())[promptId]);
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect
    .poll(() => supportedHostQueueCounts(page))
    .toEqual({ running: 0, pending: 0 });
  await waitForHostGraphSettled(page);
  return promptId;
}

/** A queued child's execution error as one content-free line (null when it records none). */
async function childFailure(page: Page, promptId: string) {
  const response = await page.request.get(
    new URL(`/history/${encodeURIComponent(promptId)}`, hostUrl).href,
  );
  if (response.status() !== 200)
    return `history unreadable (HTTP ${response.status()})`;
  return childExecutionError((await response.json())[promptId]);
}

/** A child's one published video by its relative name, the digest of its bytes and its run window. */
async function childOutput(page: Page, promptId: string) {
  const historyResponse = await page.request.get(
    new URL(`/history/${encodeURIComponent(promptId)}`, hostUrl).href,
  );
  expect(historyResponse.status()).toBe(200);
  const published = childPublication((await historyResponse.json())[promptId]);
  const url = new URL("/view", hostUrl);
  for (const key of ["filename", "subfolder", "type"] as const)
    url.searchParams.set(key, published.view[key]);
  const response = await page.request.get(url.href);
  expect(response.status()).toBe(200);
  const bytes = await response.body();
  expect(bytes.length).toBeGreaterThan(0);
  return {
    video: published.video,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
    executionStartMs: published.executionStartMs,
    executionEndMs: published.executionEndMs,
  };
}

const FILM = process.env.H3_CONTEXT_REFERENCE_FILM ?? "";

test(`reference film ${FILM || "(none selected)"} generates and assembles through the real UI on the supplied host`, async ({
  page,
  context,
}) => {
  test.skip(
    FILM === "",
    "one explicitly authorized supplied-host film is required",
  );
  test.setTimeout(100 * 60_000);
  if (!hostUrl || !candidateBundle || candidateBackendMode !== "exact")
    throw new Error(
      "the exact installed candidate and supplied host are required",
    );
  const fixtureValue = process.env.H3_CONTEXT_REFERENCE_FILM_FIXTURE;
  const modelsValue = process.env.H3_CONTEXT_REFERENCE_FILM_MODELS;
  const evidenceValue = process.env.H3_CONTEXT_REFERENCE_FILM_EVIDENCE;
  if (!fixtureValue || !modelsValue || !evidenceValue)
    throw new Error(
      "the film fixture, the model choices and the owned evidence path are required",
    );
  const plan = filmPlan(
    JSON.parse(
      await readFile(projectOwnedPath(repositoryRoot, fixtureValue), "utf8"),
    ),
  );
  if (plan === null || plan.film !== FILM)
    throw new Error("invalid reference film fixture");
  // A film with references of its own carries one image and one video that the host already
  // holds (the input folder), named here; a text film makes its own card.
  const userReference = plan.kind === "user_reference";
  const userImage = process.env.H3_CONTEXT_REFERENCE_FILM_IMAGE ?? "";
  const userVideo = process.env.H3_CONTEXT_REFERENCE_FILM_VIDEO ?? "";
  if (
    userReference &&
    (!/^[A-Za-z0-9_.-]{1,120}$/.test(userImage) ||
      !/^[A-Za-z0-9_.-]{1,120}$/.test(userVideo))
  )
    throw new Error(
      "a film with references of its own needs the names of its image and its video",
    );
  const models = modelChoices(
    JSON.parse(
      await readFile(projectOwnedPath(repositoryRoot, modelsValue), "utf8"),
    ),
  );
  if (models === null) throw new Error("invalid model choices");
  const evidence = projectOwnedPath(repositoryRoot, evidenceValue);
  await mkdir(evidence, { recursive: true });
  const count = plan.durations.length;
  const ordinals = plan.durations.map((_, index) => index + 1);

  const observation: Record<string, unknown> = {
    schema: "h3.context.reference_film_host_observation.v1",
    film: plan.film,
    redactions: REDACTIONS,
    shots: plan.shots.map((shot) => ({
      textSha256: sha(shot.text),
      startMilliseconds: shot.startMilliseconds,
      endMilliseconds: shot.endMilliseconds,
      hardBoundary: shot.hardBoundary,
    })),
    textRun: plan.textRun,
    targetSeconds: plan.targetSeconds,
    policy: plan.policy,
    plannedBoundaries: plan.boundaries,
  };
  const redactionCounts = { paths: 0 };
  const raw = new Map<string, unknown[]>();
  const stored: Record<string, unknown[]> = {};
  const routeStatuses: Array<{
    label: string;
    status: number;
    error: string | null;
  }> = [];
  const queued: Array<{
    promptId: string;
    kind: "still" | "child";
    summary: ReturnType<typeof summarizeReferenceChild> | null;
    summaryProblem: string | null;
    counts: { nodes: number; links: number };
  }> = [];
  const ownedByChild: Array<{
    segmentId: string;
    nodes: number;
    links: number;
  }> = [];
  const submissions = new Map<string, string>(); // queue prompt id -> segment id
  const executions: Array<Record<string, unknown>> = [];
  const tasks = new Set<Promise<void>>();
  let projection: ProductionWorkbenchProjection | undefined;
  let primaryFailed = false;

  const keep = (task: Promise<void>) => {
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };
  const settle = async () => {
    while (tasks.size > 0) await Promise.all([...tasks]);
  };
  page.on("response", (response) => {
    const request = response.request();
    if (request.method() !== "POST") return;
    const path = normalizeM2508HostApiPath(new URL(response.url()).pathname);
    const body = request.postDataJSON();
    const status = response.status();
    if (path.endsWith("/prompt")) {
      const prompt = body?.prompt as Record<string, QueuedNode> | undefined;
      if (prompt === undefined) return;
      const kind = classifyQueued(prompt);
      if (kind === "other") return;
      const counts = graphCounts(prompt);
      const summary = kind === "child" ? summarizeReferenceChild(prompt) : null;
      const summaryProblem =
        kind === "child"
          ? compiledSummaryProblem(
              prompt,
              plan.shots.map((shot) => shot.text),
            )
          : null;
      keep(
        (async () => {
          routeStatuses.push({ label: `prompt.${kind}`, status, error: null });
          if (status !== 200) return;
          queued.push({
            promptId: String((await response.json()).prompt_id),
            kind,
            summary,
            summaryProblem,
            counts,
          });
        })().catch(() => {
          routeStatuses.push({ label: "prompt:read", status: -1, error: null });
        }),
      );
      return;
    }
    const action = typeof body?.action === "string" ? body.action : null;
    const label =
      path === PLANNING_ROUTE
        ? `planning.${action}`
        : path === MANAGED_SEQUENCE_ROUTE
          ? `managed.${action}`
          : path === PRODUCTION_ROUTE
            ? `production.${action}`
            : null;
    if (label === null) return;
    // The owned set the product itself bound for a child: real IDs, counted, never kept.
    if (label === "managed.bind_prepared_child") {
      const owned = ownedCounts(body?.payload?.observation);
      const segmentId = body?.payload?.segment_id;
      if (owned !== null && typeof segmentId === "string")
        ownedByChild.push({ segmentId, ...owned });
    }
    keep(
      (async () => {
        if (status < 200 || status >= 300) {
          let error: string | null = null;
          try {
            const refusal = await response.json();
            if (
              typeof refusal?.error === "string" &&
              /^[a-z][a-z0-9_]{0,95}$/.test(refusal.error)
            )
              error = refusal.error;
          } catch {
            error = null;
          }
          routeStatuses.push({ label, status, error });
          return;
        }
        routeStatuses.push({ label, status, error: null });
        if (status === 204) return;
        const json = await response.json();
        if (path === PRODUCTION_ROUTE) {
          projection = decodeProductionWorkbenchProjection(json);
          return;
        }
        if (path === MANAGED_SEQUENCE_ROUTE) {
          if (
            action === "record_submission" &&
            typeof body?.payload?.queue_prompt_id === "string" &&
            typeof body?.payload?.segment_id === "string"
          )
            submissions.set(
              body.payload.queue_prompt_id,
              body.payload.segment_id,
            );
          const execution = (json as Record<string, unknown>)?.execution;
          if (execution !== null && typeof execution === "object")
            executions.push(execution as Record<string, unknown>);
          if (
            action !== "authorize_sequence" &&
            action !== "start_sequence" &&
            action !== "prepare_sequence_child"
          )
            return;
        }
        raw.set(label, [...(raw.get(label) ?? []), json]);
        stored[label] = [
          ...(stored[label] ?? []),
          contentChecked(json, redactionCounts),
        ];
      })().catch(() => {
        routeStatuses.push({ label: `${label}:read`, status: -1, error: null });
      }),
    );
  });
  const lastRaw = <T>(label: string) => {
    const values = raw.get(label);
    if (values === undefined || values.length === 0)
      throw new Error(`no ${label} response was observed`);
    return values[values.length - 1] as T;
  };

  expect(await supportedHostQueueCounts(page)).toEqual({
    running: 0,
    pending: 0,
  });
  const injectionCount = candidateInjectionCount(context);
  await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
  await waitForH3Registration(page);
  await assertCandidateBundleInjection(page, context, injectionCount);
  // The picker lists the loaders it finds on the canvas when it mounts: load them first.
  const userRow = { images: 1, videos: 1 } as unknown as VisualSequenceRow;
  if (userReference)
    await loadVisualSources(page, userRow, {
      image: userImage,
      video: userVideo,
    });
  const shell = await openH3AppModeTab(page, `h3-context-reference-${FILM}`);
  const overlay = page.locator('[data-h3-nle-surface="overlay_v1"]');
  const openOverlay = async (pane: "sequence" | "assets") => {
    await shell.locator('[data-h3-director-function="clip_editor"]').click();
    await shell.locator('[data-h3-nle-entry="open"]').click();
    await expect(overlay).toHaveCount(1);
    await overlay.locator(`[data-h3-nle-pane="${pane}"]`).first().click();
  };
  try {
    // ------------------------------------------------ Settings > Models: the files, by name
    await shell.locator('[data-page-id="settings"]').click();
    const chosen: Record<string, { file: string; steps: number | null }> = {};
    for (const [slot, file] of Object.entries(models.files)) {
      const select = page.locator(`#h3-model-${slot}`);
      await expect(select).toBeEnabled({ timeout: 30_000 });
      await select.selectOption(file);
      await expect(select).toHaveValue(file);
      const steps = models.steps[slot];
      if (steps !== undefined) {
        const stepSelect = page.locator(`#h3-model-${slot}-steps`);
        await expect(stepSelect).toBeVisible();
        await stepSelect.selectOption(String(steps));
        await expect(stepSelect).toHaveValue(String(steps));
      }
      chosen[slot] = { file, steps: steps ?? null };
    }
    // Read back what the page now shows, by name: the record names each file, never a path.
    observation.modelFiles = chosen;

    if (userReference) {
      // Back to the Task mode page: the user's image and video are chosen there, as a user does.
      await shell.locator('[data-page-id="context"]').click();
      // The idea field becomes every child's `summary`: it carries the film's own text, never the
      // helper's stock sentence (A11, 2026-12-13); `compiledSummaryProblem` checks each child below.
      const canvas = await prepareVisualCanvas(
        page,
        shell,
        userRow,
        plan.shots[0]!.text,
      );
      observation.contextBootstrap = sha(
        await runVisualContext(page, canvas.compiled),
      );
      observation.userReferences = {
        imageNameSha256: sha(userImage),
        videoNameSha256: sha(userVideo),
      };
    } else
      observation.contextBootstrap = sha(
        await bootstrapTextContext(page, plan.shots[0]!.text),
      );
    await shell.locator('[data-page-id="production"]').click();
    await expect
      .poll(() => projection !== undefined, { timeout: 30_000 })
      .toBe(true);

    // ------------------------------------------------ planning, through the UI only
    const section = page.locator("[data-h3-nle-planning-status]");
    await expect(section).toBeVisible({ timeout: 30_000 });
    const control = (name: string) =>
      section.locator(`[data-h3-nle-control="planning.${name}"]`);
    await control("target_seconds").fill(String(plan.targetSeconds));
    await control("policy").selectOption(plan.policy);
    await expect(control("target_seconds")).toHaveValue(
      String(plan.targetSeconds),
    );
    await expect(control("policy")).toHaveValue(plan.policy);
    // The product's default (continuous joins) stays; shot changes still cut.
    await expect(control("segment_joins")).toHaveValue("continuous");
    await control("prepare_context").click();
    await expect(section).toHaveAttribute(
      "data-h3-nle-planning-status",
      "prepared",
      { timeout: 60_000 },
    );
    await control("review_storyboard").click();
    const shots = section.locator(".h3-nle-storyboard > li");
    for (const [index, entry] of plan.shots.entries()) {
      await control("add_row").click();
      await expect(shots).toHaveCount(index + 1);
      const shot = shots.nth(index);
      await shot.locator('input[type="text"]').fill(entry.text);
      await shot
        .locator('input[type="number"]')
        .nth(0)
        .fill(String(entry.startMilliseconds));
      await shot
        .locator('input[type="number"]')
        .nth(1)
        .fill(String(entry.endMilliseconds));
      const hard = shot.locator('input[type="checkbox"]');
      if (entry.hardBoundary) await hard.check();
      if (entry.hardBoundary) await expect(hard).toBeChecked();
      else await expect(hard).not.toBeChecked();
    }
    await control("admit_reviewed").click();
    await expect(control("propose")).toBeEnabled({ timeout: 30_000 });
    await control("propose").click();
    await expect(control("approve_import")).toBeEnabled({ timeout: 60_000 });
    await expect(
      section.locator('[data-h3-nle-region="proposal"] [data-h3-nle-segment]'),
    ).toHaveCount(count);
    await expect(
      section.locator('[data-h3-nle-status="proposal-blockers"]'),
    ).toHaveCount(0);
    // The route is taken: the card is pending, and the product shows no reason for a fallback. A
    // film with references of its own makes no card, so neither status is shown.
    const card = section.locator(
      '[data-h3-nle-status="planning-reference-card"]',
    );
    if (userReference) await expect(card).toHaveCount(0);
    else await expect(card).toHaveAttribute("data-code", "pending");
    await expect(
      section.locator('[data-h3-nle-status="planning-reference-route"]'),
    ).toHaveCount(0);
    const holds = await section
      .locator('[data-h3-nle-status="proposal-holds"]')
      .evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("data-codes")),
      );
    observation.proposalHolds = holds;
    const shownJoins = await section
      .locator('[data-h3-nle-region="proposal"] [data-h3-nle-join]')
      .evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("data-h3-nle-join")),
      );
    expect(shownJoins).toEqual([...plan.boundaries]);
    observation.shownJoins = shownJoins;
    // Approving makes the card before the plan is imported: the browser queues the still.
    await control("approve_import").click();
    if (!userReference)
      await expect(card).toHaveAttribute("data-code", "ready", {
        timeout: 20 * 60_000,
      });
    await expect(section).toHaveAttribute(
      "data-h3-nle-planning-status",
      "imported",
      { timeout: 60_000 },
    );
    await settle();
    const stills = queued.filter((entry) => entry.kind === "still");
    expect(stills).toHaveLength(userReference ? 0 : 1);
    observation.still = userReference
      ? null
      : { promptSha256: sha(stills[0]!.promptId), ...stills[0]!.counts };
    const proposal = (
      decodeProductionPlanningResponse(
        lastRaw("planning.propose"),
      ) as PlanningProjection
    ).proposal!;
    expect(proposal.segments.map((segment) => segment.join_policy)).toEqual([
      "cut",
      ...plan.boundaries,
    ]);
    expect(
      proposal.segments.map((segment) => segment.duration_seconds),
    ).toEqual([...plan.durations]);
    observation.proposalJoins = proposal.segments.map(
      (segment) => segment.join_policy,
    );
    const ordinalOf = new Map(
      proposal.segments.map((segment) => [segment.segment_id, segment.ordinal]),
    );

    // ------------------------------------------------ readiness and Start in the Sequence tab
    await openOverlay("sequence");
    const sequence = page.locator('[data-h3-nle-region="sequence"]');
    await sequence.locator('[data-h3-nle-control="readiness.request"]').click();
    await expect(
      sequence.locator('[data-h3-nle-status="readiness"]'),
    ).toHaveAttribute("data-state", "ready", { timeout: 60_000 });
    await sequence
      .locator('[data-h3-nle-control="production.refresh"]')
      .click();
    await expect
      .poll(() =>
        projection?.segments.map(
          (segment) => segment.duration.requestedMilliseconds,
        ),
      )
      .toEqual(plan.durations.map((seconds) => seconds * 1000));
    observation.segmentModes = projection!.segments.map(
      (segment) => segment.taskMode,
    );
    // Nothing child-shaped is queued before Start (the still is not one).
    expect(queued.filter((entry) => entry.kind === "child")).toEqual([]);

    await sequence.locator('[data-h3-nle-control="sequence.start"]').click();
    await sequence
      .locator('[data-h3-nle-control="sequence.replace_confirm"]')
      .click();
    await expect
      .poll(
        async () => {
          const failure = sequence.locator(
            '[data-h3-nle-status="sequence-failure"]',
          );
          const failed =
            (await failure.count()) === 0
              ? null
              : await failure.getAttribute("data-code");
          if (failed !== null)
            throw new Error(`managed sequence refused: ${failed}`);
          const state = await sequence
            .locator('[data-h3-nle-status="sequence"]')
            .getAttribute("data-state");
          if (isSequenceStopState(state)) {
            await settle();
            const childErrors: Array<string | null> = [];
            for (const entry of queued.filter((item) => item.kind === "child"))
              childErrors.push(await childFailure(page, entry.promptId));
            observation.childFailures = childErrors;
            throw new Error(sequenceStopMessage(state, childErrors));
          }
          return state;
        },
        { timeout: 80 * 60_000, intervals: [1000] },
      )
      .toBe("finished");
    await expect
      .poll(() => supportedHostQueueCounts(page))
      .toEqual({ running: 0, pending: 0 });
    await sequence
      .locator('[data-h3-nle-control="production.refresh"]')
      .click();
    await expect
      .poll(() =>
        projection?.segments.every(
          (segment) => segment.artifactState === "complete",
        ),
      )
      .toBe(true);
    await settle();

    // ------------------------------------------------ the executions and each queued child
    const authorizations = routeStatuses.filter(
      (entry) => entry.label === "managed.authorize_sequence",
    );
    expect(authorizations).toHaveLength(1);
    expect(authorizations[0]!.status).toBeGreaterThanOrEqual(200);
    expect(authorizations[0]!.status).toBeLessThan(300);
    expect(
      routeStatuses.filter((entry) => entry.error === "production_cut_drift"),
    ).toEqual([]);
    const executionByOrdinal = new Map<number, Record<string, unknown>>();
    for (const execution of executions) {
      const ordinal = ordinalOf.get(String(execution.segment_id));
      if (ordinal !== undefined) executionByOrdinal.set(ordinal, execution);
    }
    observation.executions = ordinals.map((ordinal) => ({
      ordinal,
      record: contentChecked(
        executionByOrdinal.get(ordinal) ?? null,
        redactionCounts,
      ),
    }));
    expect(
      referenceExecutionProblems(executionByOrdinal, plan.boundaries),
    ).toEqual([]);

    const childEntries = queued.filter((entry) => entry.kind === "child");
    expect(childEntries).toHaveLength(count);
    const byOrdinal = childEntries
      .map((entry) => ({
        ...entry,
        ordinal: ordinalOf.get(submissions.get(entry.promptId) ?? "") ?? 0,
      }))
      .sort((left, right) => left.ordinal - right.ordinal);
    expect(byOrdinal.map((entry) => entry.ordinal)).toEqual(ordinals);
    const summaries = byOrdinal.map((entry) => entry.summary!);
    expect(
      referenceChildProblems(
        summaries,
        plan.boundaries,
        userReference ? "user_image_and_video" : "card",
      ),
    ).toEqual([]);
    // A14c: each child queued its own seed (, plan revision 14).
    expect(childSeedProblems(summaries)).toEqual([]);
    expect(
      byOrdinal.flatMap((entry) =>
        entry.summaryProblem === null
          ? []
          : [`child ${entry.ordinal}: ${entry.summaryProblem}`],
      ),
    ).toEqual([]);
    observation.queuedChildren = byOrdinal.map((entry) => ({
      ordinal: entry.ordinal,
      promptSha256: sha(entry.promptId),
      ...entry.summary,
      queuedNodes: entry.counts.nodes,
      queuedLinks: entry.counts.links,
    }));

    // ------------------------------------------------ A6: the owned sets the product bound
    const owned = ordinals.map((ordinal) => {
      const segmentId = [...ordinalOf.entries()].find(
        ([, value]) => value === ordinal,
      )?.[0];
      return ownedByChild.filter((entry) => entry.segmentId === segmentId);
    });
    expect(owned.every((rows) => rows.length >= 1)).toBe(true);
    const ownedSets = owned.flat();
    observation.ownedSets = {
      perChild: owned.map((rows, index) => ({
        ordinal: index + 1,
        bindings: rows.map((row) => ({ nodes: row.nodes, links: row.links })),
      })),
      verdict: censusVerdict(ownedSets),
      stillQueuedGraph: userReference ? null : stills[0]!.counts,
    };
    expect(censusVerdict(ownedSets).withinCeilings).toBe(true);

    // ------------------------------------------------ published files and run windows
    const outputs = [];
    for (const entry of byOrdinal)
      outputs.push({
        ordinal: entry.ordinal,
        ...(await childOutput(page, entry.promptId)),
      });
    observation.outputs = outputs;
    observation.segments = projection!.segments.map((segment) => ({
      ordinal: segment.ordinal,
      mode: segment.taskMode,
      requestedMilliseconds: segment.duration.requestedMilliseconds,
      frameCount: segment.deliveredGeometry?.frameCount ?? null,
      width: segment.deliveredGeometry?.width ?? null,
      height: segment.deliveredGeometry?.height ?? null,
      artifactState: segment.artifactState,
    }));

    // ------------------------------------------------ assembly through the product
    observation.assemblyOffer = assemblyOffer(projection!);
    const productionRefresh = sequence.locator(
      '[data-h3-nle-control="production.refresh"]',
    );
    await expect
      .poll(
        async () => {
          const reason = assemblyBlocker(projection!);
          if (reason !== null) await productionRefresh.click();
          return reason;
        },
        { timeout: 120_000, intervals: [5_000] },
      )
      .toBeNull();
    await sequence.locator('[data-h3-nle-control="assembly.assemble"]').click();
    await refreshProductionAssembly(sequence, 10 * 60_000);
    await expect.poll(() => projection?.assembly.state).toBe("succeeded");
    await sequence
      .locator('[data-h3-nle-control="production.refresh"]')
      .click();
    await expect
      .poll(() =>
        projection?.segments.length === count
          ? continuityProblems(projection.segments)
          : null,
      )
      .toEqual([]);
    observation.assembly = {
      state: projection!.assembly.state,
      aggregate:
        projection!.outputs.find((output) => output.segmentId === null)
          ?.state ?? null,
    };
    expect(
      projection!.outputs.find((output) => output.segmentId === null)?.state,
    ).toBe("ready");

    await settle();
    expect(
      routeStatuses.filter(
        (entry) => entry.status === -1 || entry.status >= 500,
      ),
    ).toEqual([]);
    observation.status = "generated_and_assembled";
  } catch (error) {
    primaryFailed = true;
    observation.status = "failed";
    observation.failureType = error instanceof Error ? error.name : "unknown";
    observation.failureMessage =
      error instanceof Error
        ? error.message.split("\n")[0]!.slice(0, 200)
        : null;
    throw error;
  } finally {
    const cleanupErrors: string[] = [];
    try {
      observation.queue = await supportedHostQueueCounts(page);
    } catch {
      cleanupErrors.push("queue_observation_failed");
    }
    // Never clear a shared queue or history, interrupt a prompt or release active work.
    if (
      projection &&
      JSON.stringify(observation.queue) ===
        JSON.stringify({ running: 0, pending: 0 })
    ) {
      try {
        const read = await post(
          page,
          PRODUCTION_ROUTE,
          encodeProductionAction("reference.cleanup.read", "read_projection", {
            workspaceHandle: projection.workspaceHandle,
          }),
        );
        expect(read.status).toBe(200);
        const released = await post(
          page,
          PRODUCTION_ROUTE,
          encodeProductionAction(
            "reference.cleanup.release",
            "release_workspace",
            { projection: decodeProductionWorkbenchProjection(read.body) },
          ),
        );
        observation.cleanup = { read: read.status, release: released.status };
        expect(released).toEqual({ status: 204, body: null });
      } catch {
        cleanupErrors.push("workspace_release_failed");
      }
    }
    await settle().catch(() => undefined);
    observation.routeStatuses = routeStatuses;
    observation.cleanupErrors = cleanupErrors;
    observation.storedBodies = stored;
    observation.pathRedactions = redactionCounts.paths;
    observation.disposition = primaryFailed ? "FAIL" : "OBSERVED";
    await writeFile(
      resolve(evidence, `reference-film-observation-${plan.film}.json`),
      JSON.stringify(observation, null, 2) + "\n",
      { flag: "wx" },
    );
    if (!primaryFailed) expect(cleanupErrors).toEqual([]);
  }
});
