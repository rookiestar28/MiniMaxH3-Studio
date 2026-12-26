// Linux supplied-host rows that need a server restart or a file system the product does not trust.
// One invocation runs one phase, so the runner can require "1 passed, 0 skipped" for each:
//   retain               a model-free run finishes a segment; its output is retained with Keep verified
//                        media on; workspace recovery and draft recovery are switched on and saved.
//   after_restart        the same directory on a new server: the retained media is listed with the same
//                        identity and restores; the workspace record restores; the draft reopens without
//                        its video, which is relinked from the retained media, shown in the editor,
//                        rendered to a final video and downloaded.
//   unqualified_storage  the user directory is on 9p: retention and recovery refuse with a typed reason,
//                        import and preview still work.
// Missing inputs fail with a named reason. No timing or screenshot assertion; the decoded picture is
// counted in non-black samples of the monitor canvas, as the Linux media-tools journey does.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

import type { BrowserContext, Locator, Page, Response } from "@playwright/test";

import { expect, test } from "../../host/fixture";
import { decodeOutputStatus } from "../../../../src/contracts/authoringOutputCodec";
import {
  decodeTimelineHistoryProjectionV2,
  encodeAuthoringAction,
} from "../../../../src/contracts/authoringWorkbenchCodec";
import { decodeRecoveryStatus } from "../../../../src/contracts/projectRecoveryCodec";
import { decodeRetainedAssetsResponse } from "../../../../src/contracts/retainedAssetsCodec";
import { decodeWorkspaceStateResponse } from "../../../../src/contracts/workspaceStateCodec";
import {
  assertCandidateBundleInjection,
  candidateBackendMode,
  candidateBundle,
  candidateInjectionCount,
  hostUrl,
  instrumentHostGraphLoads,
  openH3AppModeTab,
  waitForH3Registration,
  waitForHostGraphSettled,
} from "../../host/environment";
import {
  CLIP_FIXTURES,
  journeyFailure,
  postHostAction,
  readClipLocators,
  requireEnv,
  runModelFreeProduction,
  startExecutionWatch,
} from "../../host/mediaHostJourney";
import { openExportPanel } from "../../helpers/nleExport";
import { seekPlayhead } from "../../helpers/nleTimeline";

const PHASE = process.env.H3_CONTEXT_LINUX_MATRIX_PHASE;
const PHASES = ["retain", "after_restart", "unqualified_storage"] as const;
if (!PHASES.some((phase) => phase === PHASE))
  journeyFailure(`H3_CONTEXT_LINUX_MATRIX_PHASE must be one of ${PHASES}`);
const STATE_FILE = requireEnv("H3_CONTEXT_LINUX_MATRIX_STATE");
const RETAINED_ROUTE = "/h3-context/retained-assets";
const WORKSPACE_ROUTE = "/h3-context/workspace-state";
const DRAFT_ROUTE = "/h3-context/project-recovery";
const AUTHORING_ROUTE = "/h3-context/v1/authoring/action";
const IMPORT_ROUTE = "/h3-context/v1/production/authoring-import";
const RENDER_ROUTE = "/h3-context/v1/authoring/render";
const RENDER_TIMEOUT_MS = 900_000;
const SETTLE_TIMEOUT_MS = 120_000;
const MINIMUM_DECODED_PIXEL_SAMPLES = 16;

type RecordedState = Readonly<{
  assetId: string;
  byteLength: number;
  width: number;
  height: number;
  frameCount: number;
  recordCount: number;
  draftProjects: readonly string[];
}>;

async function openHost(page: Page, context: BrowserContext) {
  if (hostUrl === undefined)
    journeyFailure("H3_CONTEXT_HOST_URL is not supplied");
  if (candidateBundle === null || candidateBackendMode !== "exact")
    journeyFailure("an exact installed candidate is required");
  const initialInjectionCount = candidateInjectionCount(context);
  await page.goto(hostUrl, { waitUntil: "domcontentloaded" });
  await waitForH3Registration(page);
  await assertCandidateBundleInjection(page, context, initialInjectionCount);
  await instrumentHostGraphLoads(page);
  await waitForHostGraphSettled(page);
}

/** The response to the request of one intent on a route, caused by `act`. */
async function answered(
  page: Page,
  route: string,
  intent: string,
  act: () => Promise<unknown>,
): Promise<unknown> {
  const pending = page.waitForResponse(
    (response: Response) =>
      // The product calls through ComfyUI's fetchApi, which puts /api in front of the route.
      new URL(response.url()).pathname.replace(/^\/api(?=\/)/, "") === route &&
      (response.request().postDataJSON() as { intent?: unknown } | null)
        ?.intent === intent,
    { timeout: SETTLE_TIMEOUT_MS },
  );
  await act();
  const response = await pending;
  expect(response.status(), `${route} ${intent}`).toBe(200);
  return response.json();
}

async function openSettings(container: Locator) {
  await container.locator('nav.h3n button[data-page-id="settings"]').click();
}

async function openProduction(container: Locator) {
  await container.locator('nav.h3n button[data-page-id="production"]').click();
}

async function openClipEditor(page: Page, container: Locator) {
  await openProduction(container);
  await container.locator('[data-h3-director-function="clip_editor"]').click();
  await page.locator('[data-h3-nle-entry="open"]').click();
  const overlay = page.locator('[data-h3-nle-surface="overlay_v1"]');
  await expect(overlay).toBeVisible({ timeout: 30_000 });
  return overlay;
}

/** The editor's project menu: the project file controls, with draft recovery, sit inside it. */
async function openProjectMenu(overlay: Locator) {
  const menu = overlay.locator("details.h3-project-menu").first();
  if ((await menu.getAttribute("open")) === null)
    await menu.locator("summary").click();
  await expect(menu).toHaveAttribute("open", "");
  return menu;
}

/** Imports the finished Production output into the open editor. */
async function importProduction(page: Page, overlay: Locator) {
  await overlay.locator('[data-h3-nle-pane="assets"]').click();
  const imported = page.waitForResponse(
    (response) => new URL(response.url()).pathname.endsWith(IMPORT_ROUTE),
    { timeout: SETTLE_TIMEOUT_MS },
  );
  await overlay
    .locator('[data-h3-nle-control="asset.import_production"]')
    .click();
  expect((await imported).status()).toBe(200);
  await expect(overlay.locator("[data-h3-nle-asset]").first()).toBeVisible({
    timeout: SETTLE_TIMEOUT_MS,
  });
}

/**
 * Inserts the first asset and waits until the monitor decodes a picture inside it, which only the
 * media itself can give. Returns the editor's workspace handle.
 */
async function insertAndDecode(page: Page, overlay: Locator): Promise<string> {
  await overlay.locator('[data-h3-nle-pane="assets"]').click();
  const inserted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith(AUTHORING_ROUTE) &&
      (response.request().postDataJSON() as { action?: string } | null)
        ?.action === "apply_timeline_transaction",
    { timeout: SETTLE_TIMEOUT_MS },
  );
  await overlay
    .locator('[data-h3-nle-asset] [data-h3-nle-control="asset.insert"]')
    .first()
    .click();
  const response = await inserted;
  expect(response.status()).toBe(200);

  const canvas = overlay.locator(".h3-nle-monitor canvas");
  await expect(canvas).toHaveCount(1, { timeout: SETTLE_TIMEOUT_MS });
  const seek = overlay.locator('[data-h3-nle-control="transport.seek"]');
  await expect(seek).toHaveAttribute("aria-disabled", "false", {
    timeout: SETTLE_TIMEOUT_MS,
  });
  await seekPlayhead(page, seek, 12);
  await expect(seek).toHaveAttribute("aria-valuenow", "12");
  await expect
    .poll(
      () =>
        canvas.evaluate((element) => {
          const target = element as HTMLCanvasElement;
          const data = target
            .getContext("2d")!
            .getImageData(0, 0, target.width, target.height).data;
          let colors = 0;
          for (let index = 0; index < data.length; index += 64)
            if (data[index]! + data[index + 1]! + data[index + 2]! > 40)
              colors++;
          return colors;
        }),
      { timeout: SETTLE_TIMEOUT_MS },
    )
    .toBeGreaterThanOrEqual(MINIMUM_DECODED_PIXEL_SAMPLES);
  const sent = response.request().postDataJSON() as {
    payload: { workspace_handle: string };
  };
  return sent.payload.workspace_handle;
}

async function retainedStatus(page: Page, container: Locator) {
  return decodeRetainedAssetsResponse(
    await answered(page, RETAINED_ROUTE, "status", () =>
      openSettings(container),
    ),
  );
}

/**
 * Renders the timeline, previews the result and downloads it. The file is checked against the job's
 * own status, and the preview against a decoded picture. The card's words follow the host's
 * language, so its parts are found by structure.
 */
async function renderAndDownload(
  page: Page,
  overlay: Locator,
  handle: string,
  minimumFrames: number,
): Promise<void> {
  await openExportPanel(overlay);
  const render = overlay.locator('[data-h3-nle-region="render"]');
  await expect(render).toHaveAttribute("data-h3-nle-render", "available");
  const actions = render.locator(".h3a-output-actions");
  // Any end of the job ends the wait, so a failed render is reported at once.
  const ended = page.waitForResponse(
    async (response) => {
      const path = new URL(response.url()).pathname.replace(/^\/api(?=\/)/, "");
      if (!path.startsWith(RENDER_ROUTE) || response.status() !== 200)
        return false;
      try {
        const { phase } = decodeOutputStatus(await response.json());
        return ["succeeded", "failed", "cancelled"].includes(phase);
      } catch {
        return false;
      }
    },
    { timeout: RENDER_TIMEOUT_MS },
  );
  await actions.locator("button").first().click();
  const rendered = decodeOutputStatus(await (await ended).json());
  expect([rendered.phase, rendered.failure]).toEqual(["succeeded", null]);
  expect(rendered.workspace_handle).toBe(handle);
  expect(rendered.availability).toBe("available");
  const output = rendered.output!;
  expect(output.frame_count).toBeGreaterThanOrEqual(minimumFrames);

  // The last button of a finished, available job is the preview.
  const link = actions.locator('a[download="authoring-final.mp4"]');
  await expect(link).toBeVisible({ timeout: SETTLE_TIMEOUT_MS });
  await actions.locator("button").last().click();
  const video = render.locator("video");
  await expect(video).toHaveAttribute("src", /^blob:/, {
    timeout: SETTLE_TIMEOUT_MS,
  });
  await expect
    .poll(
      () => video.evaluate((node) => (node as HTMLVideoElement).readyState),
      { timeout: SETTLE_TIMEOUT_MS },
    )
    .toBeGreaterThanOrEqual(1);
  expect(
    await video.evaluate((node) => (node as HTMLVideoElement).duration),
  ).toBeCloseTo(output.frame_count / 24, 2);
  await video.evaluate((node) => {
    (node as HTMLVideoElement).currentTime = 0.5;
  });
  await expect
    .poll(
      () =>
        video.evaluate((node) => {
          const source = node as HTMLVideoElement;
          if (source.seeking || source.readyState < 2) return 0;
          const target = document.createElement("canvas");
          target.width = source.videoWidth;
          target.height = source.videoHeight;
          const context = target.getContext("2d")!;
          context.drawImage(source, 0, 0);
          const data = context.getImageData(
            0,
            0,
            target.width,
            target.height,
          ).data;
          let colors = 0;
          for (let index = 0; index < data.length; index += 64)
            if (data[index]! + data[index + 1]! + data[index + 2]! > 40)
              colors++;
          return colors;
        }),
      { timeout: SETTLE_TIMEOUT_MS },
    )
    .toBeGreaterThanOrEqual(MINIMUM_DECODED_PIXEL_SAMPLES);

  const downloading = page.waitForEvent("download", {
    timeout: SETTLE_TIMEOUT_MS,
  });
  await link.click();
  const download = await downloading;
  expect(await download.failure()).toBeNull();
  const digest = createHash("sha256");
  let bytes = 0;
  for await (const chunk of (await download.createReadStream())!) {
    digest.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  expect(bytes).toBe(output.byte_length);
  expect(`sha256:${digest.digest("hex")}`).toBe(output.output_fingerprint);
  await download.delete();
  await test.info().attach("relinked-final-render-readback", {
    contentType: "application/json",
    body: JSON.stringify({
      job_handle: rendered.job_handle,
      output_fingerprint: output.output_fingerprint,
      byte_length: output.byte_length,
      frame_count: output.frame_count,
    }),
  });
}

if (PHASE === "retain") {
  test("Linux host: a finished segment is retained and recovery is saved", async ({
    context,
    page,
  }) => {
    test.setTimeout(20 * 60_000);
    const locators = readClipLocators(
      requireEnv("H3_CONTEXT_R6_CLIP_LOCATORS"),
    );
    await openHost(page, context);
    const container = await openH3AppModeTab(page, "h3-linux-matrix");
    await startExecutionWatch(page);
    const clip = CLIP_FIXTURES[0];
    await runModelFreeProduction(page, container, {
      locator: locators[0]!,
      frames: clip.frames,
      label: clip.key,
    });

    // Retention and workspace recovery are off until this user switches them on.
    const before = await retainedStatus(page, container);
    expect(before.projection.supported).toBe(true);
    expect(before.projection.enabled).toBe(false);
    const enabled = decodeRetainedAssetsResponse(
      await answered(page, RETAINED_ROUTE, "set_enabled", () =>
        page.locator('[data-h3-focus-key="settings-retained-enable"]').click(),
      ),
    );
    expect(enabled.projection.enabled).toBe(true);
    const recovery = decodeWorkspaceStateResponse(
      await answered(page, WORKSPACE_ROUTE, "set_enabled", () =>
        page.locator('[data-h3-focus-key="settings-recovery-enable"]').click(),
      ),
    );
    expect(recovery.error).toBeNull();

    await openProduction(container);
    const retainButton = page.locator(
      '[data-h3-focus-key="production-retain-output"]',
    );
    await expect(retainButton).not.toHaveAttribute("aria-disabled", "true", {
      timeout: SETTLE_TIMEOUT_MS,
    });
    const retained = decodeRetainedAssetsResponse(
      await answered(page, RETAINED_ROUTE, "retain", () =>
        retainButton.click(),
      ),
    );
    expect(retained.error).toBeNull();
    expect(retained.retained_id).not.toBeNull();
    const row = retained.projection.assets.find(
      (asset) => asset.asset_id === retained.retained_id,
    );
    expect(row?.state).toBe("retained");

    // Draft recovery of an editor project that holds the imported output. The video links stay off,
    // so a reopened draft asks for its media again.
    const overlay = await openClipEditor(page, container);
    await importProduction(page, overlay);
    const menu = await openProjectMenu(overlay);
    const draft = menu.locator("[data-h3-project-recovery]");
    await expect(draft).toBeVisible({ timeout: 30_000 });
    await answered(page, DRAFT_ROUTE, "settings", () =>
      draft.getByRole("switch").first().click(),
    );
    const flushed = decodeRecoveryStatus(
      await answered(page, DRAFT_ROUTE, "flush", () =>
        draft.locator('[data-h3-nle-action="save-project-recovery"]').click(),
      ),
    );
    const draftProjects = flushed.records.map((record) => record.project_id);
    expect(draftProjects.length).toBeGreaterThan(0);

    // Save the workspace state now instead of waiting for the sampler's own clock. The editor covers
    // the sidebar, so it is closed first.
    await overlay.locator('[data-h3-nle-action="close"]').click();
    await expect(overlay).toBeHidden({ timeout: 30_000 });
    await openSettings(container);
    const saved = decodeWorkspaceStateResponse(
      await answered(page, WORKSPACE_ROUTE, "save", () =>
        page.locator('[data-h3-focus-key="settings-recovery-save"]').click(),
      ),
    );
    expect(saved.error).toBeNull();
    const recordCount = saved.projection.records.length;
    expect(recordCount).toBeGreaterThan(0);

    const recorded: RecordedState = {
      assetId: row!.asset_id,
      byteLength: row!.byte_length,
      width: row!.width,
      height: row!.height,
      frameCount: row!.frame_count,
      recordCount,
      draftProjects,
    };
    await writeFile(STATE_FILE, JSON.stringify(recorded), "utf8");
  });
} else if (PHASE === "after_restart") {
  test("Linux host: retained media and recovery survive a restart", async ({
    context,
    page,
  }) => {
    test.setTimeout(20 * 60_000);
    const recorded = JSON.parse(
      await readFile(STATE_FILE, "utf8"),
    ) as RecordedState;
    await openHost(page, context);
    const container = await openH3AppModeTab(page, "h3-linux-matrix");

    const listed = await retainedStatus(page, container);
    expect(listed.projection.enabled).toBe(true);
    const row = listed.projection.assets.find(
      (asset) => asset.asset_id === recorded.assetId,
    );
    expect(row, "the retained media is listed after the restart").toBeDefined();
    expect([
      row!.byte_length,
      row!.width,
      row!.height,
      row!.frame_count,
      row!.state,
    ]).toEqual([
      recorded.byteLength,
      recorded.width,
      recorded.height,
      recorded.frameCount,
      "retained",
    ]);
    await page
      .locator('[data-h3-focus-key="settings-retained-asset"]')
      .selectOption(recorded.assetId);
    const restored = decodeRetainedAssetsResponse(
      await answered(page, RETAINED_ROUTE, "restore", () =>
        page.locator('[data-h3-focus-key="settings-retained-restore"]').click(),
      ),
    );
    expect(restored.error).toBeNull();
    expect(restored.restored).not.toBeNull();

    const select = page.locator(
      '[data-h3-focus-key="settings-recovery-record"]',
    );
    await expect(select.locator("option")).not.toHaveCount(1, {
      timeout: SETTLE_TIMEOUT_MS,
    });
    const recordId = await select
      .locator("option")
      .nth(1)
      .getAttribute("value");
    await select.selectOption(recordId!);
    const recovered = decodeWorkspaceStateResponse(
      await answered(page, WORKSPACE_ROUTE, "restore", () =>
        page.locator('[data-h3-focus-key="settings-recovery-restore"]').click(),
      ),
    );
    expect(recovered.error).toBeNull();
    expect(recovered.recovered).not.toBeNull();

    // The recovery session asks for its status only until it has one, which happens before this point, so
    // opening the editor asks nothing. The user's own refresh button in the project menu asks again.
    const overlay = await openClipEditor(page, container);
    const menu = await openProjectMenu(overlay);
    const drafts = decodeRecoveryStatus(
      await answered(page, DRAFT_ROUTE, "status", () =>
        menu.locator('[data-h3-nle-action="refresh-project-recovery"]').click(),
      ),
    );
    expect(drafts.records.map((record) => record.project_id)).toEqual(
      expect.arrayContaining([...recorded.draftProjects]),
    );

    // The draft reopens without its video; the user relinks it from the retained media, and only then
    // is it a media the editor can show.
    await menu
      .locator(".h3-project-recovery-catalog select")
      .selectOption(recorded.draftProjects[0]!);
    await answered(page, DRAFT_ROUTE, "restore", () =>
      menu.locator(".h3-project-recovery-catalog button").first().click(),
    );
    const missing = menu.locator(".h3-project-media-row");
    await expect(missing).toHaveCount(1, { timeout: SETTLE_TIMEOUT_MS });
    await openProjectMenu(overlay);
    await answered(page, RETAINED_ROUTE, "list", () =>
      menu.locator("[data-h3-project-file] fieldset > button").click(),
    );
    await missing.locator("select").selectOption(recorded.assetId);
    await missing.locator("button").click();
    await expect(missing).toHaveCount(0, { timeout: SETTLE_TIMEOUT_MS });
    await menu.locator("summary").click();

    const handle = await insertAndDecode(page, overlay);
    const reply = await postHostAction(
      page,
      AUTHORING_ROUTE,
      encodeAuthoringAction("h3-linux-matrix-read", "read_timeline_history", {
        workspace_handle: handle,
      }),
    );
    expect(reply.status).toBe(200);
    const history = decodeTimelineHistoryProjectionV2(reply.body);
    expect(history.authoring.clips.map((clip) => clip.durationFrames)).toEqual([
      recorded.frameCount,
    ]);
    // A relinked video exports too.
    await test.step("render and download the relinked clip", () =>
      renderAndDownload(page, overlay, handle, recorded.frameCount));
  });
} else {
  test("Linux host: an unqualified file system refuses retention and recovery", async ({
    context,
    page,
  }) => {
    test.setTimeout(20 * 60_000);
    const locators = readClipLocators(
      requireEnv("H3_CONTEXT_R6_CLIP_LOCATORS"),
    );
    await openHost(page, context);
    const container = await openH3AppModeTab(page, "h3-linux-matrix");
    await startExecutionWatch(page);
    const clip = CLIP_FIXTURES[0];
    await runModelFreeProduction(page, container, {
      locator: locators[0]!,
      frames: clip.frames,
      label: clip.key,
    });

    const status = await retainedStatus(page, container);
    expect(status.projection.supported).toBe(false);
    const recovery = page.locator('[data-h3-recovery="true"]');
    await expect(recovery).toBeVisible({ timeout: 30_000 });
    await expect(
      page.locator('[data-h3-focus-key="settings-recovery-enable"]'),
    ).toBeDisabled();

    // Import and preview need volatile storage only, so they still work on this file system.
    const overlay = await openClipEditor(page, container);
    await importProduction(page, overlay);
    await insertAndDecode(page, overlay);
  });
}
