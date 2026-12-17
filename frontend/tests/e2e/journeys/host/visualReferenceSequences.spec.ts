import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { Route } from "@playwright/test";

import {
  decodeProductionWorkbenchProjection,
  encodeProductionAction,
  type ProductionWorkbenchProjection,
} from "../../../../src/contracts/productionWorkbenchCodec";
import {
  decodeProductionPlanningResponse,
  PRODUCTION_AUTOMATIC_PLAN_SCHEMA,
} from "../../../../src/contracts/productionPlanningCodec";
import {
  INPUT_GEOMETRY_RECEIPT_SCHEMA,
  INPUT_GEOMETRY_REQUEST_SCHEMA,
  INPUT_VIDEO_IDENTITY_RECEIPT_SCHEMA,
  INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA,
} from "../../../../src/host/inputGeometry";
import {
  decodeManagedSequenceMutationResult,
  MANAGED_SEQUENCE_ROUTE,
} from "../../../../src/host/managedSequenceClient";
import { expect, test } from "../../host/fixture";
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
} from "../../host/environment";
import { FAST_GENERATION_STEPS } from "../../host/fastGenerationHost";
import { copyNativeFrameOutput } from "../../host/frameModeSequence";
import {
  createSequenceSubmissionAttribution,
  parseSequenceDiagnosticAttributes,
  sequenceDiagnosticAttributes,
} from "../../host/frameSequenceDiagnostics";
import { normalizeM2508HostApiPath } from "../../host/m25_08RequestClassification";
import { post, ownedPath } from "../../host/productionRuntimeRow";
import { projectOwnedPath } from "../../host/projectOwnedPath";
import {
  classifyVisualHostOutcome,
  createRequestCensus,
  VISUAL_ANCHOR_CLASS,
  visualAccelerationFields,
  visualAccelerationHolds,
  visualAccelerationHoldsAt,
  visualLatticeFrames,
  visualAnchorLength,
  visualNativeParityFields,
  visualNativeSelection,
  visualReferenceFields,
  visualReferenceFieldsHold,
  visualSequenceMediaRoot,
  visualSequenceRows,
  type VisualAccelerationFields,
  type VisualNativeSelection,
  type VisualReferenceFields,
  type VisualRefusedTemplateStatus,
  type VisualStage,
} from "../../host/visualReferenceSequence";
import {
  installVisualTemplateVariant,
  loadVisualSources,
  planVisualSequence,
  prepareVisualCanvas,
  runVisualContext,
} from "../../host/visualReferenceSequencePage";
import {
  productionAssemblyObservation,
  refreshProductionAssembly,
} from "../../helpers/productionAssembly";

const ROUTE = "/h3-context/v1/production/action";
const SEAM_LABELS = ["smooth", "visible_change", "unmeasured"] as const;

// H1, then H2. One explicitly authorized supplied-host row per run, driven only through the public
// sidebar and Clip editor. Nothing is read from the host process: every observer is a page request
// or response listener, a decoded public projection or a closed diagnostic attribute.
for (const row of visualSequenceRows) {
  test(`visual reference sequence ${row.id} generates and assembles on the supplied host`, async ({
    page,
    context,
  }) => {
    test.skip(
      process.env.H3_CONTEXT_VISUAL_SEQUENCE_ROW !== row.id,
      "one explicitly authorized supplied-host row is required",
    );
    test.setTimeout(90 * 60_000);
    if (!hostUrl || !candidateBundle || candidateBackendMode !== "exact")
      throw new Error(
        "the exact installed candidate and supplied host are required",
      );
    const evidenceValue = process.env.H3_CONTEXT_VISUAL_SEQUENCE_EVIDENCE;
    if (!evidenceValue) throw new Error("an owned evidence path is required");
    const phase = process.env.H3_CONTEXT_VISUAL_SEQUENCE_PHASE;
    if (phase !== "prepare" && phase !== "generate")
      throw new Error("explicit prepare or generate phase is required");
    // How the acceleration reaches the children. `template_variant` is the owner-directed one-value
    // variant of the served template, which forced it before the product could. `product` serves the
    // host's own template untouched and requires the product's fast generation to supply it, at the
    // setting's default steps. The mode is named explicitly, so a missing value never picks one.
    const accelerationMode = process.env.H3_CONTEXT_VISUAL_ACCELERATION;
    if (
      accelerationMode !== "template_variant" &&
      accelerationMode !== "product"
    )
      throw new Error("an explicit acceleration mode is required");
    // The frozen sha256 of the host's original Ref2VA template; a different body is never run.
    const templateSHA256 = process.env.H3_CONTEXT_VISUAL_TEMPLATE_SHA256;
    if (
      accelerationMode === "template_variant" &&
      (!templateSHA256 || !/^[0-9a-f]{64}$/.test(templateSHA256))
    )
      throw new Error("the frozen original template identity is required");
    const image = process.env.H3_CONTEXT_VISUAL_IMAGE_INPUT ?? null;
    const video = process.env.H3_CONTEXT_VISUAL_VIDEO_INPUT ?? null;
    const evidence = projectOwnedPath(repositoryRoot, evidenceValue);
    const mediaRoot = ownedPath(visualSequenceMediaRoot(evidenceValue));
    await mkdir(evidence, { recursive: true });
    const observation: Record<string, unknown> = {
      schema: "h3.context.visual_sequence_host_observation.v1",
      row: row.id,
      accelerationMode,
    };
    let stage: VisualStage = "bootstrap";
    let projection: ProductionWorkbenchProjection | undefined;
    let observedFailureCode: string | null = null;
    let startAccepted = false;
    let admissionRefused = false;
    let captureGap = false;
    let primaryFailed = false;
    let template:
      Awaited<ReturnType<typeof installVisualTemplateVariant>> | undefined;
    let templateRefused: VisualRefusedTemplateStatus | null = null;
    let accelerationFailed = false;
    const routeFailures: number[] = [];
    const queuedPromptIds: string[] = [];
    const childSummaries: Array<{
      fields: VisualReferenceFields;
      selection: VisualNativeSelection;
      acceleration: VisualAccelerationFields;
    }> = [];
    const identity = {
      epochs: [] as Array<{ image: number; video: number }>,
      current: { image: 0, video: 0 },
      receipts: { image: 0, video: 0 },
      failures: 0,
      other: 0,
    };
    const census = createRequestCensus();
    const origin = Date.now();
    const attribution = createSequenceSubmissionAttribution();
    const productionResponses = new Set<Promise<void>>();
    const track = (task: Promise<void>) => {
      productionResponses.add(task);
      void task.finally(() => productionResponses.delete(task));
    };
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      census.observe(request.method(), pathname, Date.now() - origin);
      if (request.method() !== "POST") return;
      const path = normalizeM2508HostApiPath(pathname);
      if (path === "/h3-context/v1/input/geometry") {
        try {
          const body = request.postDataJSON() as Record<string, unknown>;
          if (
            body?.schema === INPUT_VIDEO_IDENTITY_REQUEST_SCHEMA &&
            body.kind === "video"
          )
            identity.current.video += 1;
          else if (body?.schema === INPUT_GEOMETRY_REQUEST_SCHEMA)
            identity.current.image += 1;
          else identity.other += 1;
        } catch {
          identity.other += 1;
        }
        return;
      }
      if (!pathname.endsWith("/prompt")) return;
      let prompt: unknown;
      try {
        prompt = request.postDataJSON()?.prompt;
      } catch {
        captureGap = true;
        return;
      }
      if (
        prompt === null ||
        typeof prompt !== "object" ||
        !Object.values(prompt as Record<string, { class_type?: string }>).some(
          (node) => node.class_type === VISUAL_ANCHOR_CLASS,
        )
      )
        return;
      identity.epochs.push(identity.current);
      identity.current = { image: 0, video: 0 };
      try {
        childSummaries.push({
          fields: visualReferenceFields(prompt, row),
          selection: visualNativeSelection(prompt),
          acceleration: visualAccelerationFields(prompt),
        });
      } catch {
        // A child whose compiled shape cannot be read is a lost oracle, never an assumed pass.
        captureGap = true;
      }
    });
    page.on("response", (response) => {
      const pathname = new URL(response.url()).pathname;
      const path = normalizeM2508HostApiPath(pathname);
      const method = response.request().method();
      if (method !== "POST") return;
      if (path === "/h3-context/v1/input/geometry") {
        track(
          (async () => {
            if (response.status() !== 200) {
              identity.failures += 1;
              return;
            }
            const body = (await response.json()) as Record<string, unknown>;
            if (body.schema === INPUT_VIDEO_IDENTITY_RECEIPT_SCHEMA)
              identity.receipts.video += 1;
            else if (body.schema === INPUT_GEOMETRY_RECEIPT_SCHEMA)
              identity.receipts.image += 1;
            else identity.failures += 1;
          })().catch(() => {
            identity.failures += 1;
          }),
        );
        return;
      }
      if (
        path === MANAGED_SEQUENCE_ROUTE ||
        path === "/h3-context/v1/production/planning/action" ||
        path.endsWith("/prompt")
      ) {
        track(
          (async () => {
            if (response.status() !== 200) return;
            if (path.endsWith("/prompt")) {
              const id = (await response.json()).prompt_id;
              if (typeof id === "string" && id.length > 0) {
                attribution.prompt(id);
                const sent = response.request().postDataJSON()?.prompt;
                if (
                  sent !== null &&
                  typeof sent === "object" &&
                  Object.values(
                    sent as Record<string, { class_type?: string }>,
                  ).some((node) => node.class_type === VISUAL_ANCHOR_CLASS)
                )
                  queuedPromptIds.push(id);
              } else attribution.unavailable();
            } else if (path === MANAGED_SEQUENCE_ROUTE) {
              const request = response.request().postDataJSON();
              if (
                request?.action !== "authorize_sequence" &&
                request?.action !== "record_submission"
              )
                return;
              const result = decodeManagedSequenceMutationResult(
                await response.json(),
              );
              const payload = request.payload;
              if (
                request.action === "authorize_sequence" &&
                typeof payload?.expected_plan_fingerprint === "string"
              ) {
                startAccepted = true;
                attribution.authorize(
                  result.parentSequenceId,
                  payload.expected_plan_fingerprint,
                );
              } else if (
                request.action === "record_submission" &&
                payload?.parent_sequence_id === result.parentSequenceId &&
                typeof payload.segment_id === "string" &&
                typeof payload.queue_prompt_id === "string"
              )
                attribution.submission(
                  result.parentSequenceId,
                  payload.segment_id,
                  payload.queue_prompt_id,
                );
              else attribution.unavailable();
            } else {
              const request = response.request().postDataJSON();
              if (
                request?.action !== "import_plan" &&
                request?.action !== "read_plan"
              )
                return;
              const plan = decodeProductionPlanningResponse(
                await response.json(),
              );
              if (plan.schema === PRODUCTION_AUTOMATIC_PLAN_SCHEMA)
                attribution.plan(plan.plan_fingerprint, plan.segment_ids);
              else attribution.unavailable();
            }
          })().catch(() => attribution.unavailable()),
        );
        return;
      }
      if (path !== ROUTE) return;
      track(
        (async () => {
          const action = response.request().postDataJSON()?.action;
          const expected =
            action === "create_workspace_from_context"
              ? 201
              : action === "release_workspace"
                ? 204
                : 200;
          if (response.status() !== expected) {
            routeFailures.push(response.status());
            return;
          }
          if (action !== "release_workspace")
            projection = decodeProductionWorkbenchProjection(
              await response.json(),
            );
        })().catch(() => {
          routeFailures.push(-1);
        }),
      );
    });
    const readSnapshot = async () => {
      try {
        const panel = page.locator("[data-h3-nle-sequence-ui]");
        if ((await panel.count()) !== 1) return null;
        const values = Object.fromEntries(
          await Promise.all(
            sequenceDiagnosticAttributes.map(
              async (key) =>
                [key, await panel.getAttribute(`data-h3-nle-${key}`)] as const,
            ),
          ),
        );
        return parseSequenceDiagnosticAttributes(values);
      } catch {
        attribution.unavailable();
        return null;
      }
    };
    expect(await supportedHostQueueCounts(page)).toEqual({
      running: 0,
      pending: 0,
    });
    const injectionCount = candidateInjectionCount(context);
    await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
    await waitForH3Registration(page);
    await assertCandidateBundleInjection(page, context, injectionCount);
    // IMPORTANT: the owner caps every supplied-host generation at 8 steps with the acceleration LoRA.
    // A queue request of a native child that carries neither never reaches the host, however the
    // template came to be, so a failed variant cannot start a 20-step job.
    const refuseSlowChild = async (route: Route) => {
      if (route.request().method() !== "POST") return route.continue();
      let prompt: unknown;
      try {
        prompt = route.request().postDataJSON()?.prompt;
      } catch {
        return route.continue();
      }
      if (
        prompt === null ||
        typeof prompt !== "object" ||
        !Object.values(prompt as Record<string, { class_type?: string }>).some(
          (node) => node.class_type === VISUAL_ANCHOR_CLASS,
        )
      )
        return route.continue();
      let holds = false;
      try {
        holds = visualAccelerationHolds(visualAccelerationFields(prompt));
      } catch {
        holds = false;
      }
      if (holds) return route.continue();
      accelerationFailed = true;
      return route.abort("blockedbyclient");
    };
    try {
      if (accelerationMode === "template_variant") {
        template = await installVisualTemplateVariant(
          page,
          context,
          templateSHA256!,
        );
        if (template.preflight.status !== "applied") {
          templateRefused = template.preflight.status;
          throw new Error("the served template is not the frozen original");
        }
      }
      await page.route("**/prompt", refuseSlowChild);
      await loadVisualSources(page, row, { image, video });
      const shell = await openH3AppModeTab(
        page,
        `h3-context-visual-sequence-${row.id}`,
      );
      const canvas = await prepareVisualCanvas(page, shell, row);
      observation.canvasReferenceFields = canvas.fields;
      attribution.bootstrap(await runVisualContext(page, canvas.compiled));
      stage = "planning";
      await shell.locator('[data-page-id="production"]').click();
      await expect
        .poll(() => projection !== undefined, { timeout: 30_000 })
        .toBe(true);
      try {
        await planVisualSequence(page, row);
      } catch (error) {
        admissionRefused =
          (await page
            .locator('[data-h3-nle-status="proposal-blockers"]')
            .count()) > 0;
        throw error;
      }
      stage = "readiness";
      // IMPORTANT: planning import keeps Production selected; the launcher mounts only in Clip editor.
      await shell.locator('[data-h3-director-function="clip_editor"]').click();
      await shell.locator('[data-h3-nle-entry="open"]').click();
      await page.locator("#h3-nle-tab-sequence").click();
      const sequence = page.locator('[data-h3-nle-region="sequence"]');
      await sequence
        .locator('[data-h3-nle-control="readiness.request"]')
        .click();
      await expect(
        sequence.locator('[data-h3-nle-status="readiness"]'),
      ).toHaveAttribute("data-state", "ready", { timeout: 60_000 });
      await sequence
        .locator('[data-h3-nle-control="production.refresh"]')
        .click();
      await expect
        .poll(() => projection?.segments.map((segment) => segment.taskMode))
        .toEqual([...row.modes]);
      expect(
        projection!.segments.map(
          (segment) => segment.duration.requestedMilliseconds / 1000,
        ),
      ).toEqual([...row.durations]);
      observation.phase = phase;
      observation.preparedDurations = [...row.durations];
      observation.preparedModes = [...row.modes];
      if (phase === "prepare") {
        expect(childSummaries).toEqual([]);
        expect(queuedPromptIds).toEqual([]);
        observation.status = "prepared_without_generation";
        stage = "complete";
        return;
      }
      // IMPORTANT: the real UI captures bindings and updates its accepted owned-graph reference.
      // A second test runner or a synthetic executed event would bypass that lifecycle proof.
      stage = "start";
      census.markStart();
      await sequence.locator('[data-h3-nle-control="sequence.start"]').click();
      await sequence
        .locator('[data-h3-nle-control="sequence.replace_confirm"]')
        .click();
      stage = "children";
      if (accelerationMode === "product") {
        // The panel's fast generation line exists only once Start has made its decision; it is recorded as
        // the closed attributes the panel owns and never asserted, so an unreadable panel cannot fail a run
        // whose compiled prompts say what actually happened.
        const line = page.locator('[data-h3-nle-status="fast-generation"]');
        const notice = page.locator(
          '[data-h3-nle-status="fast-generation-notice"]',
        );
        try {
          await expect(line).toHaveCount(1, { timeout: 30_000 });
          observation.fastGenerationLine = {
            mode: await line.getAttribute("data-h3-fast-generation"),
            notice:
              (await notice.count()) === 1
                ? await notice.getAttribute("data-code")
                : null,
          };
        } catch {
          observation.fastGenerationLine = { mode: "absent", notice: null };
        }
      }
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
            if (failed !== null) {
              observedFailureCode = failed;
              throw new Error(`managed sequence refused: ${failed}`);
            }
            return sequence
              .locator('[data-h3-nle-status="sequence"]')
              .getAttribute("data-state");
          },
          { timeout: 75 * 60_000, intervals: [1000] },
        )
        .toBe("finished");
      // `finished` is the UI state of both a succeeded and a cancelled parent; read the parent.
      expect((await readSnapshot())?.parentState).toBe("succeeded");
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
      expect(projection!.segments.map((segment) => segment.taskMode)).toEqual([
        ...row.modes,
      ]);
      await Promise.all(productionResponses);
      expect(childSummaries).toHaveLength(row.durations.length);
      expect(queuedPromptIds).toHaveLength(row.durations.length);
      // The acceleration requirement, read from the compiled prompt of every queued child. In the
      // product mode the steps must be exactly the setting's default: the product, not the template, chose them.
      accelerationFailed ||= !childSummaries.every((child) =>
        accelerationMode === "product"
          ? visualAccelerationHoldsAt(child.acceleration, FAST_GENERATION_STEPS)
          : visualAccelerationHolds(child.acceleration),
      );
      expect(accelerationFailed).toBe(false);
      if (template === undefined) expect(accelerationMode).toBe("product");
      else {
        expect(template.report().refused).toBe(0);
        expect(template.report().served).toBeGreaterThanOrEqual(1);
      }
      // Every child carries the complete ordered retained set, with no soundtrack or audio.
      for (const child of childSummaries)
        expect(visualReferenceFieldsHold(child.fields)).toBe(true);
      // The native source is the canvas the sidebar prepared. Geometry and weights must match it;
      // the authored intent and the seeds legitimately differ per child and are only recorded.
      const parity = childSummaries.map((child) =>
        visualNativeParityFields(canvas.selection, child.selection),
      );
      for (const fields of parity) {
        expect(fields.width).toBe(true);
        expect(fields.height).toBe(true);
        expect(fields.length).toBe(true);
        expect(fields.models).toBe(true);
      }
      expect(
        new Set(
          childSummaries.map((child) => JSON.stringify(child.selection.models)),
        ).size,
      ).toBe(1);
      // Each child re-verifies every retained source, so no receipt is ever reused.
      expect(identity.epochs).toHaveLength(row.durations.length);
      for (const epoch of identity.epochs) {
        expect(epoch.image).toBeGreaterThanOrEqual(row.images);
        expect(epoch.video).toBeGreaterThanOrEqual(row.videos);
      }
      expect(identity.failures).toBe(0);
      expect(identity.other).toBe(0);
      if (row.videos === 0)
        expect(identity.epochs.every((epoch) => epoch.video === 0)).toBe(true);
      observation.queuedNativeChildren = childSummaries.map((child, index) => ({
        ordinal: index + 1,
        fields: child.fields,
        parity: parity[index],
        modelSelectionDigest: createHash("sha256")
          .update(JSON.stringify(child.selection.models))
          .digest("hex"),
        // Only a closed kind and a numeric literal cross the evidence boundary, never the upstream graph.
        anchorLength: visualAnchorLength(child.selection),
      }));
      observation.identityRequestsPerChild = identity.epochs;
      observation.identityReceipts = identity.receipts;
      expect(
        new Set(
          projection!.segments.map((segment) =>
            JSON.stringify([
              segment.deliveredGeometry?.width,
              segment.deliveredGeometry?.height,
            ]),
          ),
        ).size,
      ).toBe(1);
      expect(
        projection!.segments.map(
          (segment) => segment.deliveredGeometry?.frameCount,
        ),
      ).toEqual(row.durations.map((seconds) => visualLatticeFrames(seconds)));
      observation.children = projection!.segments.map((segment) => ({
        ordinal: segment.ordinal,
        mode: segment.taskMode,
        requestedMilliseconds: segment.duration.requestedMilliseconds,
        frameCount: segment.deliveredGeometry?.frameCount,
        width: segment.deliveredGeometry?.width,
        height: segment.deliveredGeometry?.height,
        artifactState: segment.artifactState,
      }));
      stage = "assembly";
      await sequence
        .locator('[data-h3-nle-control="assembly.assemble"]')
        .click();
      await refreshProductionAssembly(sequence, 10 * 60_000);
      await expect.poll(() => projection?.assembly.state).toBe("succeeded");
      // The seam report: one measured or explicitly unmeasured line per cut, in boundary order.
      const seams = projection!.assembly.seams;
      expect(seams).toHaveLength(row.durations.length - 1);
      expect(seams.map((seam) => seam.boundaryIndex)).toEqual(
        seams.map((_, index) => index),
      );
      for (const seam of seams) expect(SEAM_LABELS).toContain(seam.label);
      observation.seamLabels = seams.map((seam) => seam.label);
      observation.receiptFingerprint = projection!.assembly.receiptFingerprint;
      observation.childReceiptCount =
        projection!.assembly.artifactReceiptFingerprints.length;
      expect(observation.childReceiptCount).toBe(row.durations.length);
      stage = "capture";
      await mkdir(mediaRoot, { recursive: true });
      const mediaDirectory = resolve(mediaRoot, row.id);
      await mkdir(mediaDirectory, { recursive: false });
      const media = [];
      for (const [index, promptId] of queuedPromptIds.entries()) {
        const copied = await copyNativeFrameOutput(
          page,
          promptId,
          mediaDirectory,
          `child-${index + 1}.mp4`,
        );
        media.push({ ordinal: index + 1, ...copied });
      }
      observation.originalChildCopies = media;
      observation.workspaceDigest = createHash("sha256")
        .update(projection!.workspaceId)
        .digest("hex");
      await Promise.all(productionResponses);
      expect(routeFailures).toEqual([]);
      observation.status = "generated_and_assembled";
      stage = "complete";
    } catch (error) {
      primaryFailed = true;
      observation.status = "failed";
      observation.failureType = error instanceof Error ? error.name : "unknown";
      throw error;
    } finally {
      const cleanupErrors: string[] = [];
      const snapshot = await readSnapshot();
      observation.routeFailures = routeFailures;
      // Closed evidence of the one-value template variant and of each queued child's acceleration.
      observation.templateVariant = template?.report() ?? null;
      observation.acceleration = childSummaries.map((child, index) => ({
        ordinal: index + 1,
        ...child.acceleration,
      }));
      try {
        observation.queue = await supportedHostQueueCounts(page);
      } catch {
        cleanupErrors.push("queue_observation_failed");
      }
      // Never clear a shared queue/history, interrupt an unrelated prompt or release active work.
      if (
        projection &&
        JSON.stringify(observation.queue) ===
          JSON.stringify({ running: 0, pending: 0 })
      ) {
        try {
          const read = await post(
            page,
            ROUTE,
            encodeProductionAction("visual.cleanup.read", "read_projection", {
              workspaceHandle: projection.workspaceHandle,
            }),
          );
          expect(read.status).toBe(200);
          const released = await post(
            page,
            ROUTE,
            encodeProductionAction(
              "visual.cleanup.release",
              "release_workspace",
              {
                projection: decodeProductionWorkbenchProjection(read.body),
              },
            ),
          );
          observation.cleanup = { read: read.status, release: released.status };
          expect(released).toEqual({ status: 204, body: null });
        } catch {
          cleanupErrors.push("workspace_release_failed");
        }
      }
      await Promise.all(productionResponses);
      observation.assemblyDiagnostic = productionAssemblyObservation(
        projection?.assembly,
      );
      const report = attribution.report(snapshot);
      observation.sequenceDiagnostic = report;
      const requestCensus = census.report();
      observation.requestCensus = requestCensus;
      // A prepare run stops before Start, so it has no sequence outcome to classify.
      observation.outcome =
        phase === "prepare" && templateRefused === null
          ? {
              category: "prepared_only",
              disposition:
                primaryFailed || cleanupErrors.length > 0 ? "FAIL" : "PASS",
            }
          : classifyVisualHostOutcome({
              stage,
              startAccepted,
              admissionRefused,
              parentState: snapshot?.parentState ?? null,
              failureCode: observedFailureCode ?? snapshot?.failureCode ?? null,
              childStates:
                projection?.segments.map((segment) => segment.artifactState) ??
                [],
              assemblyState: projection?.assembly.state ?? null,
              captureGap:
                captureGap ||
                report.disposition === "QUESTION" ||
                requestCensus.overflow,
              cleanupErrors,
              primaryFailed,
              expectedChildren: row.durations.length,
              templateRefused,
              accelerationFailed,
            });
      observation.cleanupErrors = cleanupErrors;
      await writeFile(
        resolve(evidence, "visual-sequence-observation.json"),
        JSON.stringify(observation, null, 2),
        { flag: "wx" },
      );
      if (!primaryFailed) {
        expect(routeFailures).toEqual([]);
        expect(cleanupErrors).toEqual([]);
        expect(
          (observation.outcome as { disposition: string }).disposition,
        ).toBe("PASS");
      }
    }
  });
}
