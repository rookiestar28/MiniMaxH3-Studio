import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { productionStateLabel } from "../../../../src/components/productionStateLabels";
import { decodeProductionAuthoringImportResponse } from "../../../../src/contracts/productionAuthoringImportCodec";
import {
  decodeProductionPlanningResponse,
  PRODUCTION_AUTOMATIC_PLAN_SCHEMA,
  PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA,
  PRODUCTION_CUT_BOUNDARY_RECEIPT_SCHEMA,
  type AutomaticPlanProjection,
  type PlanningProjection,
} from "../../../../src/contracts/productionPlanningCodec";
import {
  decodeProductionWorkbenchProjection,
  encodeProductionAction,
  type ProductionWorkbenchProjection,
} from "../../../../src/contracts/productionWorkbenchCodec";
import { MANAGED_SEQUENCE_ROUTE } from "../../../../src/host/managedSequenceClient";
import { SUPPORTED_LOCALES } from "../../../../src/i18n/catalog";
import { refreshProductionAssembly } from "../../helpers/productionAssembly";
import {
  ANCHOR,
  assemblyBlocker,
  assemblyOffer,
  assetFrameCounts,
  boundaryMilliseconds,
  bootstrapPublished,
  childExecutionError,
  childPublication,
  continuityProblems,
  executionJoinProblems,
  generatedFrames,
  importedOriginalProblems,
  IMPORT_ENTRY_LIMIT,
  isSequenceStopState,
  PLANNED_ROW,
  receiptFingerprint,
  ROWS,
  rowPlan,
  sequenceStopMessage,
  spineBoundaries,
  spineEnding,
  summarizeChild,
  type QueuedNode,
} from "../../host/continuousSequenceChecks";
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

// One continuous Text to Video sequence through the product's own UI on a supplied host: a
// storyboard with one shot across the whole chain, the product's planner choosing the partition and
// the joins, the product's queue path running the browser splice, the product's assembly and the
// editor import of the originals. The cut reference row is the same plan with Cuts chosen in the
// UI. Nothing here seeds a join, writes a plan member or posts a generation graph itself; the one
// graph it posts is the model-free Context bootstrap. The opt-in row variable keeps an ordinary
// host run from touching a supplied host.
//
// Row `planned` takes its whole plan from a V2 fixture: the storyboard's shots (text, times, hard
// boundary), the policy, the join setting, and the segment lengths and joins the product's planner
// must propose. Its splice expectations follow from those joins (`plannedRow`).

const PRODUCTION_ROUTE = "/h3-context/v1/production/action";
const PLANNING_ROUTE = "/h3-context/v1/production/planning/action";
const IMPORT_ROUTE = "/h3-context/v1/production/authoring-import";

const sha = (value: string) =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

// Members whose values may name a handle, a private identifier, a file or authored text.
const HASHED_KEY =
  /(handle|prompt|intent|text|script|token|label|name|path|url)$|(^|_)ids?$|Ids?$/i;
const PATH_LIKE =
  /^[A-Za-z]:[\\/]|^\\\\|^\/(?:[A-Za-z0-9_.-]+\/)+|https?:\/\/|[\\/][^\\/\s]+\.(mp4|mkv|webm|wav|png|json)$/i;

/**
 * The closed content check every stored response body passes before it is written.
 *
 * Values of the members HASHED_KEY names become their sha256, so rows still correlate while no
 * handle, private identifier or authored text is kept (fingerprints are kept as they are). Any
 * other string that looks like a path, a file name or a URL is replaced and counted. Both
 * redactions are named in the stored record.
 */
function contentChecked(value: unknown, counts: { paths: number }): unknown {
  if (Array.isArray(value))
    return value.map((item) => contentChecked(item, counts));
  if (value === null || typeof value !== "object") {
    if (typeof value === "string" && PATH_LIKE.test(value)) {
      counts.paths += 1;
      return "[path redacted]";
    }
    return value;
  }
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const hashed = (entry: unknown) =>
      typeof entry === "string" && !entry.startsWith("sha256:")
        ? sha(entry)
        : entry;
    if (HASHED_KEY.test(key) && typeof item === "string")
      result[key] = hashed(item);
    else if (
      HASHED_KEY.test(key) &&
      Array.isArray(item) &&
      item.every((entry) => typeof entry === "string")
    )
      result[key] = item.map(hashed);
    else result[key] = contentChecked(item, counts);
  }
  return result;
}

const REDACTIONS = [
  "values of members named *handle, *prompt, *intent, *text, *script, *token, *label, *name, *path, *url, *id and *ids are replaced by their sha256 (fingerprints kept as they are)",
  "any other string that looks like a path, a file name or a URL is replaced by '[path redacted]' and counted in pathRedactions",
];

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
  // The checks, and the "/" form of a Windows subfolder, are in continuousSequenceChecks.ts.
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

for (const rowName of [...Object.keys(ROWS), PLANNED_ROW]) {
  test(`continuous sequence ${rowName} generates, assembles and imports through the real UI on the supplied host`, async ({
    page,
    context,
  }) => {
    test.skip(
      process.env.H3_CONTEXT_CONTINUOUS_SEQUENCE_ROW !== rowName,
      "one explicitly authorized supplied-host row is required",
    );
    test.setTimeout(90 * 60_000);
    if (!hostUrl || !candidateBundle || candidateBackendMode !== "exact")
      throw new Error(
        "the exact installed candidate and supplied host are required",
      );
    const fixtureValue = process.env.H3_CONTEXT_CONTINUOUS_SEQUENCE_FIXTURE;
    const evidenceValue = process.env.H3_CONTEXT_CONTINUOUS_SEQUENCE_EVIDENCE;
    if (!fixtureValue || !evidenceValue)
      throw new Error(
        "the row fixture and the owned evidence path are required",
      );
    const fixtureJson: unknown = JSON.parse(
      await readFile(projectOwnedPath(repositoryRoot, fixtureValue), "utf8"),
    );
    const fixture = rowPlan(rowName, fixtureJson);
    if (fixture === null)
      throw new Error("invalid continuous sequence fixture");
    const row = fixture.row;
    const count = fixture.durations.length;
    const ordinals = fixture.durations.map((_, index) => index + 1);
    const evidence = projectOwnedPath(repositoryRoot, evidenceValue);
    await mkdir(evidence, { recursive: true });

    const observation: Record<string, unknown> = {
      schema: "h3.context.continuous_sequence_host_observation.v1",
      row: rowName,
      redactions: REDACTIONS,
      ...(rowName === PLANNED_ROW
        ? {
            shots: fixture.shots.map((shot) => ({
              textSha256: sha(shot.text),
              startMilliseconds: shot.startMilliseconds,
              endMilliseconds: shot.endMilliseconds,
              hardBoundary: shot.hardBoundary,
            })),
            joins: row.joins,
          }
        : { shotTextSha256: sha(fixture.shots[0]!.text) }),
      targetSeconds: fixture.targetSeconds,
      policy: fixture.policy,
    };
    const redactionCounts = { paths: 0 };
    // Raw bodies stay in memory for the checks; only their content-checked copies are written.
    const raw = new Map<string, unknown[]>();
    const stored: Record<string, unknown[]> = {};
    const routeStatuses: Array<{
      label: string;
      status: number;
      error: string | null;
    }> = [];
    const queued: Array<{
      promptId: string;
      summary: ReturnType<typeof summarizeChild>;
    }> = [];
    const submissions = new Map<string, string>(); // queue prompt id -> segment id
    // segment id -> the prepared context's frame counts (present on every slot that touches a join)
    const preparedFrames = new Map<
      string,
      { generated: number | null; expected: number | null }
    >();
    const executions: Array<Record<string, unknown>> = [];
    const authoringBodies: unknown[] = [];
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
      const status = response.status();
      // CRITICAL: read a request body only for a route this row reads. A host may carry custom
      // nodes that POST form data (an image chooser posts when a prompt starts), and
      // `postDataJSON` throws on such a body; a throw in this listener fails the row.
      if (path.endsWith("/prompt")) {
        const prompt = request.postDataJSON()?.prompt as
          Record<string, QueuedNode> | undefined;
        if (
          prompt === undefined ||
          !Object.values(prompt).some((node) => node.class_type === ANCHOR)
        )
          return;
        const summary = summarizeChild(prompt);
        keep(
          (async () => {
            routeStatuses.push({ label: "prompt", status, error: null });
            if (status !== 200) return;
            queued.push({
              promptId: String((await response.json()).prompt_id),
              summary,
            });
          })().catch(() => {
            routeStatuses.push({
              label: "prompt:read",
              status: -1,
              error: null,
            });
          }),
        );
        return;
      }
      if (path.includes("/authoring/") && path !== IMPORT_ROUTE) {
        keep(
          (async () => {
            if (status >= 200 && status < 300 && status !== 204)
              authoringBodies.push(await response.json());
          })().catch(() => undefined),
        );
        return;
      }
      if (
        path !== PLANNING_ROUTE &&
        path !== MANAGED_SEQUENCE_ROUTE &&
        path !== IMPORT_ROUTE &&
        path !== PRODUCTION_ROUTE
      )
        return;
      const body = request.postDataJSON();
      const action = typeof body?.action === "string" ? body.action : null;
      const label =
        path === PLANNING_ROUTE
          ? `planning.${action}`
          : path === MANAGED_SEQUENCE_ROUTE
            ? `managed.${action}`
            : path === IMPORT_ROUTE
              ? "authoring_import"
              : path === PRODUCTION_ROUTE
                ? `production.${action}`
                : null;
      if (label === null) return;
      keep(
        (async () => {
          if (status < 200 || status >= 300) {
            // A refusal body is a single closed code; anything else is not kept.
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
            if (action === "read_prepared_child_context") {
              // Numbers only; the prepared context's prompt and handles are never kept.
              const context = json as Record<string, unknown>;
              const count = (value: unknown) =>
                Number.isSafeInteger(value) ? (value as number) : null;
              if (typeof context?.segment_id === "string")
                preparedFrames.set(context.segment_id, {
                  generated: count(context.generated_frames),
                  expected: count(context.expected_frames),
                });
            }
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
          routeStatuses.push({
            label: `${label}:read`,
            status: -1,
            error: null,
          });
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
    const shell = await openH3AppModeTab(
      page,
      `h3-context-continuous-${rowName}`,
    );
    const overlay = page.locator('[data-h3-nle-surface="overlay_v1"]');
    const openOverlay = async (pane: "sequence" | "assets") => {
      await shell.locator('[data-h3-director-function="clip_editor"]').click();
      await shell.locator('[data-h3-nle-entry="open"]').click();
      await expect(overlay).toHaveCount(1);
      await overlay.locator(`[data-h3-nle-pane="${pane}"]`).first().click();
    };
    try {
      observation.contextBootstrap = sha(
        await bootstrapTextContext(page, fixture.shots[0]!.text),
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
      await control("target_seconds").fill(String(fixture.targetSeconds));
      await control("policy").selectOption(fixture.policy);
      await expect(control("target_seconds")).toHaveValue(
        String(fixture.targetSeconds),
      );
      await expect(control("policy")).toHaveValue(fixture.policy);
      // The joined row keeps the product's default; the cut reference row chooses Cuts.
      await expect(control("segment_joins")).toHaveValue("continuous");
      if (row.joins === "cuts")
        await control("segment_joins").selectOption("cuts");
      await expect(control("segment_joins")).toHaveValue(row.joins);
      const [prepareRequest] = await Promise.all([
        page.waitForRequest(
          (request) =>
            request.method() === "POST" &&
            new URL(request.url()).pathname.endsWith(PLANNING_ROUTE) &&
            request.postDataJSON()?.action === "prepare_context",
          { timeout: 60_000 },
        ),
        control("prepare_context").click(),
      ]);
      const preparePayload = prepareRequest.postDataJSON()?.payload ?? {};
      expect(preparePayload.target_seconds).toBe(fixture.targetSeconds);
      expect(preparePayload.policy).toBe(fixture.policy);
      // The default travels as an absent member; any other setting is sent.
      expect(Object.hasOwn(preparePayload, "segment_joins")).toBe(
        row.joins !== "continuous",
      );
      observation.prepareJoinMember = preparePayload.segment_joins ?? null;
      await expect(section).toHaveAttribute(
        "data-h3-nle-planning-status",
        "prepared",
        { timeout: 60_000 },
      );
      await control("review_storyboard").click();
      const shots = section.locator(".h3-nle-storyboard > li");
      for (const [index, entry] of fixture.shots.entries()) {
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
        // IMPORTANT: a hard boundary forbids the planner to split the shot; a long shot meant to
        // be split across the chain stays unchecked, a shot that holds a line is checked.
        const hard = shot.locator('input[type="checkbox"]');
        if (entry.hardBoundary) await hard.check();
        if (entry.hardBoundary) await expect(hard).toBeChecked();
        else await expect(hard).not.toBeChecked();
      }
      await control("admit_reviewed").click();
      await expect(control("propose")).toBeEnabled({ timeout: 30_000 });
      await control("propose").click();
      await expect(control("approve_import")).toBeEnabled({ timeout: 30_000 });
      await expect(
        section.locator(
          '[data-h3-nle-region="proposal"] [data-h3-nle-segment]',
        ),
      ).toHaveCount(fixture.durations.length);
      await expect(
        section.locator('[data-h3-nle-status="proposal-blockers"]'),
      ).toHaveCount(0);
      const holds = section.locator('[data-h3-nle-status="proposal-holds"]');
      await expect(holds).toHaveCount(1);
      await expect(holds).toHaveAttribute(
        "data-codes",
        "managed_execution_qualification_pending",
      );
      // The button in a join strip switches that strip's boundary and no other. Proposing queues
      // no generation, and the restore puts the plan back before anything below reads it.
      const joinIndex = row.boundaries.indexOf("continuation_v1");
      if (joinIndex >= 0) {
        const strip = section
          .locator('[data-h3-nle-region="proposal"] [data-h3-nle-join]')
          .nth(joinIndex);
        // A boundary sits at the running sum of the segments above it.
        const boundaryMilliseconds =
          fixture.durations
            .slice(0, joinIndex + 1)
            .reduce((total, seconds) => total + seconds, 0) * 1000;
        const switchAndReadPayload = async () => {
          const [request] = await Promise.all([
            page.waitForRequest(
              (candidate) =>
                candidate.method() === "POST" &&
                new URL(candidate.url()).pathname.endsWith(PLANNING_ROUTE) &&
                candidate.postDataJSON()?.action === "propose",
              { timeout: 60_000 },
            ),
            strip
              .locator('[data-h3-nle-control="planning.switch_join"]')
              .click(),
          ]);
          return request.postDataJSON()?.payload ?? {};
        };
        const cut = await switchAndReadPayload();
        expect(cut.cut_boundaries_milliseconds).toEqual([boundaryMilliseconds]);
        await expect(strip).toHaveAttribute("data-h3-nle-join", "cut");
        await expect(strip).toHaveAttribute(
          "data-h3-nle-join-switched",
          "true",
        );
        const restored = await switchAndReadPayload();
        expect(Object.hasOwn(restored, "cut_boundaries_milliseconds")).toBe(
          false,
        );
        await expect(strip).toHaveAttribute(
          "data-h3-nle-join",
          "continuation_v1",
        );
        await expect(control("approve_import")).toBeEnabled({
          timeout: 30_000,
        });
      }
      const shownJoins = await section
        .locator('[data-h3-nle-region="proposal"] [data-h3-nle-join]')
        .evaluateAll((elements) =>
          elements.map((element) => element.getAttribute("data-h3-nle-join")),
        );
      expect(shownJoins).toEqual([...row.boundaries]);
      observation.shownJoins = shownJoins;
      await control("approve_import").click();
      await expect(section).toHaveAttribute(
        "data-h3-nle-planning-status",
        "imported",
        { timeout: 30_000 },
      );
      await settle();
      // The proposal's join members as the builder emitted them, and the imported plan's receipts.
      const proposal = (
        decodeProductionPlanningResponse(
          lastRaw("planning.propose"),
        ) as PlanningProjection
      ).proposal!;
      expect(proposal.segments.map((segment) => segment.join_policy)).toEqual([
        "cut",
        ...row.boundaries,
      ]);
      expect(
        proposal.segments.map((segment) => segment.duration_seconds),
      ).toEqual(fixture.durations);
      const plan = decodeProductionPlanningResponse(
        lastRaw("planning.import_plan"),
      ) as AutomaticPlanProjection;
      expect(plan.schema).toBe(PRODUCTION_AUTOMATIC_PLAN_SCHEMA);
      expect(plan.segment_ids).toEqual(
        proposal.segments.map((segment) => segment.segment_id),
      );
      expect(
        plan.cut_boundary_receipts.map((receipt) => receipt.join_policy),
      ).toEqual([...row.boundaries]);
      expect(
        plan.cut_boundary_receipts.map((receipt) => receipt.schema),
      ).toEqual(
        row.boundaries.map((join) =>
          join === "continuation_v1"
            ? PRODUCTION_CONTINUATION_BOUNDARY_RECEIPT_SCHEMA
            : PRODUCTION_CUT_BOUNDARY_RECEIPT_SCHEMA,
        ),
      );
      expect(
        plan.cut_boundary_receipts.map(
          (receipt) => receipt.boundary_milliseconds,
        ),
      ).toEqual(boundaryMilliseconds(fixture.durations));
      observation.proposalJoins = proposal.segments.map(
        (segment) => segment.join_policy,
      );
      observation.planBoundaries = plan.cut_boundary_receipts.map(
        (receipt) => ({
          schema: receipt.schema,
          joinPolicy: receipt.join_policy,
          boundaryMilliseconds: receipt.boundary_milliseconds,
          predecessorArtifactRequired: receipt.predecessor_artifact_required,
        }),
      );
      const ordinalOf = new Map(
        proposal.segments.map((segment) => [
          segment.segment_id,
          segment.ordinal,
        ]),
      );

      // ------------------------------------------------ readiness and Start in the Sequence tab
      // IMPORTANT: planning import keeps Production selected; the launcher mounts only in Clip editor.
      await openOverlay("sequence");
      const sequence = page.locator('[data-h3-nle-region="sequence"]');
      await sequence
        .locator('[data-h3-nle-control="readiness.request"]')
        .click();
      await expect(
        sequence.locator('[data-h3-nle-status="readiness"]'),
      ).toHaveAttribute("data-state", "ready", { timeout: 60_000 });
      // A continuous plan on a host that reports continuation shows no remedy.
      await expect(
        sequence.locator('[data-h3-nle-status="readiness-continuation"]'),
      ).toHaveCount(0);
      await sequence
        .locator('[data-h3-nle-control="production.refresh"]')
        .click();
      await expect
        .poll(() =>
          projection?.segments.map(
            (segment) => segment.duration.requestedMilliseconds,
          ),
        )
        .toEqual(fixture.durations.map((seconds) => seconds * 1000));
      expect(projection!.segments.map((segment) => segment.taskMode)).toEqual(
        ordinals.map(() => "t2va"),
      );
      expect(queued).toEqual([]);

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
            // IMPORTANT: a child that ends in `execution_error` pauses the sequence without the
            // failure marker above. Stop on those states and name each queued child's error;
            // without this the poll waits out its whole 70 minutes on a sequence that is not
            // coming back.
            if (isSequenceStopState(state)) {
              await settle();
              const childErrors: Array<string | null> = [];
              for (const entry of queued)
                childErrors.push(await childFailure(page, entry.promptId));
              observation.childFailures = childErrors;
              throw new Error(sequenceStopMessage(state, childErrors));
            }
            return state;
          },
          { timeout: 70 * 60_000, intervals: [1000] },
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

      // ------------------------------------------------ the authorization and each prepared child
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
      expect(
        [...executionByOrdinal.keys()].sort((left, right) => left - right),
      ).toEqual(ordinals);
      observation.executions = ordinals.map((ordinal) => {
        const execution = executionByOrdinal.get(ordinal)!;
        return {
          ordinal,
          schema: execution.schema,
          joinPolicy: execution.join_policy ?? null,
          route: execution.route ?? null,
          pinFrames: execution.pin_frames ?? null,
          headTrimFrames: execution.head_trim_frames ?? null,
          degradedJoinReason: execution.degraded_join_reason ?? null,
          attemptEpoch: execution.attempt_epoch,
        };
      });
      expect(executionJoinProblems(executionByOrdinal, row)).toEqual([]);

      // ------------------------------------------------ the queued graphs, as the splice made them
      expect(queued).toHaveLength(count);
      const byOrdinal = queued
        .map((entry) => ({
          ...entry,
          ordinal: ordinalOf.get(submissions.get(entry.promptId) ?? "") ?? 0,
        }))
        .sort((left, right) => left.ordinal - right.ordinal);
      expect(byOrdinal.map((entry) => entry.ordinal)).toEqual(ordinals);
      const children = byOrdinal.map((entry) => entry.summary);
      expect(children.map((child) => child.anchors)).toEqual(
        ordinals.map(() => 1),
      );
      expect(children.map((child) => child.tails)).toEqual([...row.tails]);
      expect(children.map((child) => child.finishes)).toEqual([
        ...row.finishes,
      ]);
      expect(children.map((child) => child.guides)).toEqual([...row.guides]);
      // Handles reach the queue envelope only; their values are never kept here.
      for (const child of children)
        for (const present of [
          ...child.tailHandlePresent,
          ...child.finishHandlePresent,
        ])
          expect(present).toBe(true);
      observation.queuedChildren = byOrdinal.map((entry) => ({
        ordinal: entry.ordinal,
        promptSha256: sha(entry.promptId),
        ...entry.summary,
      }));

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

      // ------------------------------------------------ assembly: the boundary receipts it minted
      // The server offers the assembly only with an authorized media runtime. Record its answer,
      // then wait for the offer, refreshing; when it never comes the row fails with the server's
      // reason instead of a bare click timeout on a disabled control (row a4-cut-r3).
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
      await sequence
        .locator('[data-h3-nle-control="assembly.assemble"]')
        .click();
      await refreshProductionAssembly(sequence, 10 * 60_000);
      await expect.poll(() => projection?.assembly.state).toBe("succeeded");
      await sequence
        .locator('[data-h3-nle-control="production.refresh"]')
        .click();
      // The continuity column never shows a managed join (see continuityProblems); the join's
      // evidence is the receipt chain: the plan's receipt schemas above, the executions with no
      // degrade, no production_cut_drift, and these receipt fingerprints, which the server binds
      // before it lets the assembly succeed.
      await expect
        .poll(() =>
          projection?.segments.length === count
            ? continuityProblems(projection.segments)
            : null,
        )
        .toEqual([]);
      const planReceipts = lastRaw<{
        cut_boundary_receipts: Array<Record<string, unknown>>;
      }>("planning.import_plan").cut_boundary_receipts;
      expect(projection!.assembly.cutBoundaryReceiptFingerprints).toEqual(
        planReceipts.map(receiptFingerprint),
      );
      observation.assembly = {
        state: projection!.assembly.state,
        receiptFingerprintsMatchPlan: true,
        continuityStates: projection!.segments.map((segment) => ({
          ordinal: segment.ordinal,
          continuityState: segment.continuityState,
        })),
        aggregate:
          projection!.outputs.find((output) => output.segmentId === null)
            ?.state ?? null,
      };
      expect(
        projection!.outputs.find((output) => output.segmentId === null)?.state,
      ).toBe("ready");

      // ------------------------------------------------ the editor import of the originals
      await overlay.locator('[data-h3-nle-action="close"]').click();
      await expect(overlay).toHaveCount(0);
      await shell
        .locator('[data-h3-director-function="production_workbench"]')
        .click();
      const segmentRows = shell.locator("ol.h3p-s > li");
      await expect(segmentRows).toHaveCount(count);
      for (let index = 0; index < count; index += 1) {
        const checkbox = segmentRows
          .nth(index)
          .locator('input[type="checkbox"]');
        await expect(checkbox).toBeEnabled();
        if (await checkbox.isChecked()) continue;
        const selected = page.waitForResponse(
          (response) =>
            normalizeM2508HostApiPath(new URL(response.url()).pathname) ===
              PRODUCTION_ROUTE &&
            response.request().postDataJSON()?.action === "set_selection",
        );
        await checkbox.click();
        expect((await selected).status()).toBe(200);
        await expect(checkbox).toBeChecked();
      }
      // The selection changes drop the plan and keep the runs, so each joined boundary is named by
      // its own run's trim, and each cut by its relation. The mark keeps the relation's code.
      const boundaryLabels = Object.fromEntries(
        (["continuation_v1", "native_handoff", "cut"] as const).map((code) => [
          code,
          SUPPORTED_LOCALES.map((locale) =>
            productionStateLabel(locale, "boundaryKind", code),
          ),
        ]),
      );
      for (const [offset, expected] of spineBoundaries(row).entries()) {
        const spine = segmentRows.nth(offset + 1).locator(".h3p-sp");
        await expect(spine.locator("i").nth(4)).toHaveAttribute(
          "data-state",
          expected.mark,
        );
        expect(
          spineEnding(
            (await spine.getAttribute("aria-label")) ?? "",
            boundaryLabels,
          ),
        ).toBe(expected.label);
      }
      await openOverlay("assets");
      const importButton = overlay.locator(
        '[data-h3-nle-control="asset.import_production"]',
      );
      // A sequence longer than the import limit imports its first IMPORT_ENTRY_LIMIT originals: with
      // every segment selected the import stays disabled, then the rest are deselected.
      const importCount = Math.min(count, IMPORT_ENTRY_LIMIT);
      if (count > IMPORT_ENTRY_LIMIT) {
        await expect(importButton).toBeDisabled();
        await overlay.locator('[data-h3-nle-action="close"]').click();
        await expect(overlay).toHaveCount(0);
        await shell
          .locator('[data-h3-director-function="production_workbench"]')
          .click();
        for (let index = IMPORT_ENTRY_LIMIT; index < count; index += 1) {
          const checkbox = segmentRows
            .nth(index)
            .locator('input[type="checkbox"]');
          const deselected = page.waitForResponse(
            (response) =>
              normalizeM2508HostApiPath(new URL(response.url()).pathname) ===
                PRODUCTION_ROUTE &&
              response.request().postDataJSON()?.action === "set_selection",
          );
          await checkbox.click();
          expect((await deselected).status()).toBe(200);
          await expect(checkbox).not.toBeChecked();
        }
        await openOverlay("assets");
      }
      await expect(importButton).toBeEnabled({ timeout: 60_000 });
      await importButton.click();
      await expect
        .poll(() => raw.has("authoring_import"), { timeout: 60_000 })
        .toBe(true);
      const imported = decodeProductionAuthoringImportResponse(
        lastRaw("authoring_import"),
      );
      const importRows = imported.receipt.rows;
      expect(importRows).toHaveLength(importCount);
      const frames = new Map<string, number>();
      await expect
        .poll(
          async () => {
            await settle();
            frames.clear();
            for (const body of authoringBodies) assetFrameCounts(body, frames);
            return importRows.every((entry) => frames.has(entry.assetId));
          },
          { timeout: 60_000 },
        )
        .toBe(true);
      // No replayed head: each imported original holds its shown frames, never the generated ones.
      // The generated count comes from the product (see generatedFrames): an unspliced slot's queued
      // anchor holds `length` as a link, which the summary records as null.
      const originals = importRows
        .map((entry) => {
          const ordinal = ordinalOf.get(entry.segmentId) ?? 0;
          const segment = projection!.segments.find(
            (item) => item.ordinal === ordinal,
          );
          const prepared = preparedFrames.get(entry.segmentId);
          return {
            ordinal,
            sourceKind: entry.sourceKind,
            importedFrames: frames.get(entry.assetId) ?? null,
            deliveredFrames: segment?.deliveredGeometry?.frameCount ?? null,
            generatedFrames: generatedFrames(
              prepared?.generated,
              segment?.duration.frameCount,
            ),
            expectedFrames: prepared?.expected ?? null,
            anchorLength: children[ordinal - 1]?.anchorLength ?? null,
          };
        })
        .sort((left, right) => left.ordinal - right.ordinal);
      observation.importedOriginals = originals;
      expect(importedOriginalProblems(originals, row)).toEqual([]);

      await settle();
      expect(
        routeStatuses.filter(
          (entry) => entry.status === -1 || entry.status >= 500,
        ),
      ).toEqual([]);
      observation.status = "generated_assembled_and_imported";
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
            encodeProductionAction(
              "continuous.cleanup.read",
              "read_projection",
              {
                workspaceHandle: projection.workspaceHandle,
              },
            ),
          );
          expect(read.status).toBe(200);
          const released = await post(
            page,
            PRODUCTION_ROUTE,
            encodeProductionAction(
              "continuous.cleanup.release",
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
        resolve(evidence, `continuous-sequence-observation-${rowName}.json`),
        JSON.stringify(observation, null, 2) + "\n",
        { flag: "wx" },
      );
      if (!primaryFailed) expect(cleanupErrors).toEqual([]);
    }
  });
}
