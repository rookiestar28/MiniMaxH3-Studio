// Linux supplied-host journey for the user-supplied media tools. One invocation runs exactly one
// phase, so the runner can require "1 passed, 0 skipped" for each:
//   working     the pinned pair is in place: the product status, the Media tools card in the three
//               locales, then two frozen clips imported, assembled on the timeline and previewed,
//               each read back through the product's own readbacks, and the timeline rendered to
//               a final video that is previewed and downloaded (no GPU, no model).
//   cannot_run  the runner restarted the host onto a pair that is admitted but cannot start: the
//               product reports `activation_failed` and shows version-free copy in three locales.
//   manual_setup  no pair on PATH or in the prefix: the card shows the pinned page and digest,
//               refuses a folder without the pair in words, accepts the pinned pair through
//               Use folder, keeps it over a reload, and the browser asks for no download.
// Missing inputs fail with a named reason; this spec never skips and has no timing, pixel or
// screenshot assertion (the decoded-picture check counts non-black samples of the monitor canvas,
// as the existing import journey does).
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { expect, test } from "../../host/fixture";
import {
  decodeOutputStatus,
  type OutputStatus,
} from "../../../../src/contracts/authoringOutputCodec";
import {
  decodeAuthoringMediaGeometry,
  AUTHORING_MEDIA_LEASE_GEOMETRY_HEADER,
} from "../../../../src/contracts/authoringMediaLeaseCodec";
import {
  decodeTimelineHistoryProjectionV2,
  encodeAuthoringAction,
} from "../../../../src/contracts/authoringWorkbenchCodec";
import {
  decodeProductionWorkbenchProjection,
  encodeProductionAction,
} from "../../../../src/contracts/productionWorkbenchCodec";
import { plainReason } from "../../../../src/components/plainReasons";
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
  leakedStrings,
  MEDIA_FEATURES,
  postHostAction,
  readClipLocators,
  requireEnv,
  returnToProductionSetup,
  runModelFreeProduction,
  settledMediaRuntimeStatus,
  startExecutionWatch,
  verifyClipFile,
} from "../../host/mediaHostJourney";
import { openExportPanel } from "../../helpers/nleExport";
import { seekPlayhead } from "../../helpers/nleTimeline";

const LOCALES = ["en", "zh-TW", "zh-CN"] as const;
type Locale = (typeof LOCALES)[number];
const PHASE = process.env.H3_CONTEXT_R6_PHASE;
if (PHASE !== "working" && PHASE !== "cannot_run" && PHASE !== "manual_setup")
  journeyFailure(
    "H3_CONTEXT_R6_PHASE must be working, cannot_run or manual_setup",
  );

// Inputs the runner supplies; each one missing is a named failure at load, never a skip.
const HOST_ROOT = requireEnv("H3_CONTEXT_HOST_ROOT");
const EXPECTED_SOURCE = requireEnv("H3_CONTEXT_R6_EXPECTED_SOURCE");
const workingInputs = () => ({
  fixtureDirectory: requireEnv("H3_CONTEXT_R6_FIXTURE_DIRECTORY"),
  hostCopyDirectory: requireEnv("H3_CONTEXT_R6_HOST_COPY_DIRECTORY"),
  locators: readClipLocators(requireEnv("H3_CONTEXT_R6_CLIP_LOCATORS")),
});
const MINIMUM_DECODED_PIXEL_SAMPLES = 16;
const SETTLE_TIMEOUT_MS = 120_000;
// A CPU render of the two clips; the journey's own limit stays above it.
const RENDER_TIMEOUT_MS = 900_000;

async function useLocale(
  container: import("@playwright/test").Locator,
  locale: Locale,
): Promise<import("@playwright/test").Locator> {
  const settingsPage = container.locator(
    'nav.h3n button[data-page-id="settings"]',
  );
  await settingsPage.click();
  const language = container.locator('[data-h3-focus-key="settings-language"]');
  await expect(language).toBeVisible({ timeout: 30_000 });
  await language.selectOption(locale);
  await expect(language).toHaveValue(locale);
  const card = container.locator('[data-h3-media-tools-placement="settings"]');
  await expect(card).toBeVisible({ timeout: 30_000 });
  return card;
}

async function cardTitle(
  card: import("@playwright/test").Locator,
): Promise<string> {
  return ((await card.locator("h3, h4").first().textContent()) ?? "").trim();
}

async function checkCardsInThreeLocales(
  container: import("@playwright/test").Locator,
  expected: "ready" | "unavailable",
): Promise<void> {
  const copy = await readMediaToolsCopy();
  for (const locale of LOCALES) {
    const card = await useLocale(container, locale);
    const text = copy[locale];
    await expect(card).toHaveAttribute("data-h3-media-tools", expected, {
      timeout: SETTLE_TIMEOUT_MS,
    });
    expect(await cardTitle(card)).toBe(text.title);
    const state = card.locator(".h3s-mt-state");
    await expect(state).toContainText(
      expected === "ready" ? text.ready : text.unavailable,
    );
    const visible = (await card.innerText()).trim();
    expect(leakedStrings(visible, HOST_ROOT), `${locale} card text`).toEqual(
      [],
    );
    if (expected === "ready") {
      // The source label comes from the locale table, not from a typed string.
      await expect(state).toContainText(
        text.source[EXPECTED_SOURCE as keyof typeof text.source],
      );
    } else {
      // The Linux wording of the manual setup has no executable suffix, and the reason sentence
      // for a tool pair that cannot start names no version and no path.
      expect(visible).not.toMatch(/\.exe\b/i);
      const reason = plainReason(locale, "mediaRuntime", "activation_failed");
      expect(reason).not.toMatch(/\d+\.\d+/);
      expect(leakedStrings(reason, HOST_ROOT)).toEqual([]);
    }
  }
}

// The card copy lives in the component module, which imports its stylesheet as inline text; the
// Playwright loader cannot read that import. The copy table is plain data between its `export`
// line and the closing `as const`, so the journey reads it from the shipped source text.
async function readMediaToolsCopy(): Promise<
  Record<
    "en" | "zh-TW" | "zh-CN",
    {
      title: string;
      ready: string;
      unavailable: string;
      source: Record<string, string>;
    }
  >
> {
  const source = await readFile(
    new URL("../../../../src/components/MediaToolsCard.tsx", import.meta.url),
    "utf8",
  );
  const start = source.indexOf("export const mediaToolsCopy = ");
  const end = source.indexOf("} as const;", start);
  if (start < 0 || end < 0)
    journeyFailure("the Media tools copy table was not found in the source");
  const literal = source.slice(
    start + "export const mediaToolsCopy = ".length,
    end + 1,
  );
  return new Function(`return (${literal});`)();
}

async function openHost(
  page: import("@playwright/test").Page,
  context: import("@playwright/test").BrowserContext,
) {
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

// The pin row of this host class, read from the product's own source: comparing the card with
// the status wire alone would only show that the card prints what the server said.
async function readArm64PinRow(): Promise<{
  releasePage: string;
  archiveName: string;
  archiveSha256: string;
}> {
  const source = await readFile(
    new URL(
      "../../../../../comfyui_h3_context/core/media_tool_pins.py",
      import.meta.url,
    ),
    "utf8",
  );
  const tag = /^_ARM64_TAG: Final = "([^"]+)"/m.exec(source)?.[1];
  const digest =
    /^_LINUX_ARM64_ARCHIVE_SHA256: Final = \(\s*"([0-9a-f]+)"[^\n]*\n\s*"([0-9a-f]+)"/m.exec(
      source,
    );
  const archiveName =
    /archive_filename="(ffmpeg-[^"]+-linuxarm64-[^"]+\.tar\.xz)"/.exec(
      source,
    )?.[1];
  if (tag === undefined || digest === null || archiveName === undefined)
    journeyFailure("the linux-arm64 pin row was not found in the source");
  return {
    releasePage: `https://github.com/BtbN/FFmpeg-Builds/releases/tag/${tag}`,
    archiveName,
    archiveSha256: `${digest[1]}${digest[2]}`,
  };
}

if (PHASE === "manual_setup") {
  test("Linux host: media tools are set up by hand from the card", async ({
    context,
    page,
  }) => {
    test.setTimeout(10 * 60_000);
    // The pinned pair sits in a folder the host was never told about; one folder is empty, and
    // one holds the same pair but others can write to it.
    const pairDirectory = requireEnv("H3_CONTEXT_R6_PAIR_DIRECTORY");
    const emptyDirectory = requireEnv("H3_CONTEXT_R6_EMPTY_DIRECTORY");
    const sharedDirectory = requireEnv("H3_CONTEXT_R6_SHARED_DIRECTORY");
    const pin = await readArm64PinRow();
    const copy = (await readMediaToolsCopy()).en;

    // The browser must never ask for the release page or the archive: the user downloads, not the
    // product. Other addresses of the same site are the host frontend's own business.
    const releaseRequests: string[] = [];
    context.on("request", (request) => {
      const url = request.url();
      if (url.includes("BtbN/FFmpeg-Builds") || url.includes(pin.archiveName))
        releaseRequests.push(url);
    });

    await openHost(page, context);
    const before = await settledMediaRuntimeStatus(page);
    expect(before.status).toBe(200);
    expect(before.sourceKind).toBe("none");
    for (const feature of ["import", "preview", "derivatives", "assembly"])
      expect(before.features[feature], feature).toBe("setup_required");
    expect(leakedStrings(before.wireText, HOST_ROOT)).toEqual([]);

    const container = await openH3AppModeTab(
      page,
      "h3-context-linux-media-manual-setup",
    );
    const card = await useLocale(container, "en");
    await expect(card).toHaveAttribute(
      "data-h3-media-tools",
      "setup_required",
      {
        timeout: SETTLE_TIMEOUT_MS,
      },
    );
    const manual = card.locator('[data-h3-media-tools-source="manual"]');
    await expect(manual).toBeVisible();
    await expect(
      manual.locator('[data-h3-media-tools-action="download"]'),
    ).toHaveAttribute("href", pin.releasePage);
    await expect(manual).toContainText(pin.archiveName);
    await expect(manual.locator("[data-h3-media-tools-sha]")).toHaveText(
      pin.archiveSha256,
    );
    // The help panel's steps are the Linux ones: sha256sum, and no Windows program name.
    await card.locator('[data-h3-media-tools-action="help"]').click();
    const help = card.locator("[data-h3-media-tools-help]");
    await expect(help).toContainText("sha256sum");
    await expect(help).toContainText(pin.archiveSha256);
    expect(await help.innerText()).not.toMatch(/\.exe\b|certutil|Get-FileHash/);
    await card.locator('[data-h3-media-tools-action="close-help"]').click();

    const folder = manual.locator('input[type="text"]');
    const useFolder = manual.locator('[data-h3-media-tools-action="primary"]');

    // A folder without the pair is refused in words, and nothing changes.
    await folder.fill(emptyDirectory);
    await useFolder.click();
    const refusal = card.locator("[data-h3-media-tools-refusal]");
    await expect(refusal).toBeVisible({ timeout: SETTLE_TIMEOUT_MS });
    const code = await refusal.getAttribute("data-h3-media-tools-refusal");
    expect(["selection_invalid_path", "selection_unsupported_pair"]).toContain(
      code,
    );
    const words = plainReason("en", "mediaRuntime", code ?? "");
    await expect(refusal).toContainText(words);
    expect(leakedStrings(words, HOST_ROOT)).toEqual([]);
    await expect(card).toHaveAttribute("data-h3-media-tools", "setup_required");

    // The right bytes in a folder others can write to are refused, and the words say the cure.
    await folder.fill(sharedDirectory);
    await useFolder.click();
    await expect(refusal).toHaveAttribute(
      "data-h3-media-tools-refusal",
      "selection_writable_by_others",
      { timeout: SETTLE_TIMEOUT_MS },
    );
    await expect(refusal).toContainText(
      plainReason("en", "mediaRuntime", "selection_writable_by_others"),
    );
    await expect(card).toHaveAttribute("data-h3-media-tools", "setup_required");

    // The folder with the pinned pair, through the same field and button.
    await folder.fill(pairDirectory);
    await useFolder.click();
    await expect(card).toHaveAttribute("data-h3-media-tools", "ready", {
      timeout: SETTLE_TIMEOUT_MS,
    });
    await expect(card.locator(".h3s-mt-state")).toContainText(
      copy.source.local_selection ?? "",
    );
    await expect(refusal).toHaveCount(0);

    // The choice is saved: a new page sees it without touching the card.
    await openHost(page, context);
    const after = await settledMediaRuntimeStatus(page);
    expect(after.sourceKind).toBe("local_selection");
    for (const feature of ["import", "preview", "derivatives", "assembly"])
      expect(after.features[feature], feature).toBe("ready");
    expect(leakedStrings(after.wireText, HOST_ROOT)).toEqual([]);
    const reopened = await openH3AppModeTab(
      page,
      "h3-context-linux-media-manual-setup-reload",
    );
    const reloadedCard = await useLocale(reopened, "en");
    await expect(reloadedCard).toHaveAttribute("data-h3-media-tools", "ready", {
      timeout: SETTLE_TIMEOUT_MS,
    });
    expect(releaseRequests).toEqual([]);
  });
} else if (PHASE === "cannot_run") {
  test("Linux host: tools that cannot start report activation_failed in three locales", async ({
    context,
    page,
  }) => {
    test.setTimeout(10 * 60_000);
    await openHost(page, context);
    const status = await settledMediaRuntimeStatus(page);
    expect(status.status).toBe(200);
    expect(status.schema).toBe("h3.context.media_runtime_status.v4");
    // Every feature that needs the pair reports the same typed reason; none is ready.
    for (const feature of ["import", "preview", "derivatives", "assembly"]) {
      expect(status.features[feature], feature).toBe("unavailable");
      expect(status.reasons[feature], feature).toBe("activation_failed");
    }
    expect(leakedStrings(status.wireText, HOST_ROOT)).toEqual([]);
    const container = await openH3AppModeTab(
      page,
      "h3-context-linux-media-cannot-run",
    );
    await checkCardsInThreeLocales(container, "unavailable");
    await useLocale(container, "en");
  });
} else {
  test("Linux host: two clips are imported, assembled and previewed with the pinned pair", async ({
    context,
    page,
  }) => {
    test.setTimeout(35 * 60_000);

    // Leg A: preconditions. Both frozen clips by digest and size, in the repository copy and in
    // the host copy the runner made inside the row's own host root.
    const inputs = workingInputs();
    const hostCopies = CLIP_FIXTURES.map((clip) => {
      verifyClipFile(inputs.fixtureDirectory, clip);
      return verifyClipFile(inputs.hostCopyDirectory, clip);
    });
    expect(hostCopies).toHaveLength(2);

    // Leg E asks for exactly one final render; a second create is a defect of the journey.
    const renderCreations: string[] = [];
    const renderStatuses: OutputStatus[] = [];
    const routePath = (url: string) =>
      new URL(url).pathname.replace(/^\/api(?=\/)/, "");
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        routePath(request.url()) === "/h3-context/v1/authoring/render"
      )
        renderCreations.push(request.url());
    });
    page.on("response", async (response) => {
      if (
        !routePath(response.url()).startsWith(
          "/h3-context/v1/authoring/render",
        ) ||
        response.status() !== 200
      )
        return;
      try {
        renderStatuses.push(decodeOutputStatus(await response.json()));
      } catch {
        // Other answers under the route, such as the preview's bytes, are not a job status.
      }
    });

    await openHost(page, context);

    // Leg B: the product's status for the pinned pair, before anything else touches it.
    const status = await settledMediaRuntimeStatus(page);
    expect(status.status).toBe(200);
    expect(status.schema).toBe("h3.context.media_runtime_status.v4");
    expect(status.resolutionState).toBe("located");
    expect(status.resolutionReason).toBe("pair_admitted");
    expect(status.sourceKind).toBe(EXPECTED_SOURCE);
    for (const feature of ["import", "preview", "derivatives", "assembly"])
      expect(status.features[feature], feature).toBe("ready");
    expect(MEDIA_FEATURES.every((feature) => feature in status.features)).toBe(
      true,
    );
    expect(leakedStrings(status.wireText, HOST_ROOT)).toEqual([]);

    const container = await openH3AppModeTab(
      page,
      "h3-context-linux-media-journey",
    );
    // Leg C: the Media tools card in the three locales on this host.
    const initialPageId = await container
      .locator('nav.h3n button[aria-current="page"]')
      .getAttribute("data-page-id");
    if (initialPageId === null) journeyFailure("no sidebar page is current");
    await checkCardsInThreeLocales(container, "ready");
    await useLocale(container, "en");
    await container
      .locator(`nav.h3n button[data-page-id="${initialPageId}"]`)
      .click();

    // Leg D: import, assemble, preview; one loop over the two clips.
    await startExecutionWatch(page);
    const importWire: Array<{
      request: Record<string, unknown>;
      status: number;
      body: unknown;
    }> = [];
    const leaseOperations: Array<{ operation: string; status: number }> = [];
    const leaseResponses: import("@playwright/test").Response[] = [];
    page.on("response", async (response) => {
      const path = new URL(response.url()).pathname.replace(/^\/api(?=\/)/, "");
      if (path.endsWith("/h3-context/v1/production/authoring-import")) {
        importWire.push({
          request: response.request().postDataJSON() as Record<string, unknown>,
          status: response.status(),
          body: await response.json().catch(() => null),
        });
      } else if (
        response.request().method() === "POST" &&
        path.startsWith("/h3-context/v1/authoring/media-source-leases")
      ) {
        const body = response.request().postDataJSON() as {
          operation?: unknown;
        } | null;
        leaseOperations.push({
          operation: String(body?.operation ?? ""),
          status: response.status(),
        });
        leaseResponses.push(response);
      }
    });

    const promptIds: string[] = [];
    for (const [index, clip] of CLIP_FIXTURES.entries()) {
      // The first clip starts from the fresh form; every later one returns to setup first.
      if (index > 0) await returnToProductionSetup(container);
      const run = await runModelFreeProduction(page, container, {
        locator: inputs.locators[index]!,
        frames: clip.frames,
        label: clip.key,
      });
      promptIds.push(run.promptId);
    }
    expect(new Set(promptIds).size).toBe(CLIP_FIXTURES.length);

    // The shipped import control prepares the Authoring target, initializes it and imports the
    // selected ready outputs in one request. The director tabs live on the Production page, and
    // the shell is still on the context page after the last run.
    await container.locator('[data-page-id="production"]').click();
    await container
      .locator('[data-h3-director-function="clip_editor"]')
      .click();
    await page.locator('[data-h3-nle-entry="open"]').click();
    const overlay = page.locator('[data-h3-nle-surface="overlay_v1"]');
    await expect(overlay).toBeVisible({ timeout: 30_000 });
    await overlay.locator('[data-h3-nle-pane="assets"]').click();
    const importControl = overlay.locator(
      '[data-h3-nle-control="asset.import_production"]',
    );
    await expect(importControl).toBeEnabled();
    await importControl.click();
    await expect.poll(() => importWire.length, { timeout: 60_000 }).toBe(1);
    const imported = importWire[0]!;
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    const entries = imported.request.entries as Array<Record<string, string>>;
    if (entries.length !== CLIP_FIXTURES.length)
      journeyFailure(
        `the import selected ${entries.length} outputs, expected ${CLIP_FIXTURES.length}`,
      );
    const authoringHandle = String(imported.request.authoring_workspace_handle);
    const productionHandle = String(
      imported.request.production_workspace_handle,
    );
    const importText = JSON.stringify(imported.body);
    expect(leakedStrings(importText, HOST_ROOT)).toEqual([]);
    expect(importText.toLowerCase()).not.toMatch(/"(?:path|url|filename)"/);

    const readHistory = async (suffix: string) => {
      const reply = await postHostAction(
        page,
        "/h3-context/v1/authoring/action",
        encodeAuthoringAction(`r6-read-${suffix}`, "read_timeline_history", {
          workspace_handle: authoringHandle,
        }),
      );
      expect(reply.status).toBe(200);
      return decodeTimelineHistoryProjectionV2(reply.body);
    };
    try {
      const afterImport = await readHistory("import");
      const videoAssets = afterImport.authoring.assets.filter(
        (asset) => asset.kind === "video",
      );
      expect(videoAssets).toHaveLength(CLIP_FIXTURES.length);
      expect(afterImport.authoring.clips).toHaveLength(0);

      // Each imported asset obtains its thumbnail through the asset lease lifecycle.
      const leaseCount = (operation: string) =>
        leaseOperations.filter((entry) => entry.operation === operation).length;
      await expect
        .poll(
          () =>
            ["create", "open", "release"].every(
              (operation) => leaseCount(operation) >= CLIP_FIXTURES.length,
            ),
          { timeout: 120_000 },
        )
        .toBe(true);
      expect(leaseOperations.every(({ status }) => status === 200)).toBe(true);
      for (const response of leaseResponses) {
        const request = response.request().postDataJSON() as {
          operation?: string;
        } | null;
        if (request?.operation !== "open") continue;
        const geometry = decodeAuthoringMediaGeometry(
          await response.headerValue(AUTHORING_MEDIA_LEASE_GEOMETRY_HEADER),
          "thumbnail",
        );
        if (geometry === null)
          journeyFailure(
            "an opened thumbnail did not bind its decoded geometry",
          );
      }

      // Assemble: insert each asset as its own timeline transaction, in order.
      for (const asset of videoAssets) {
        const card = overlay.locator(`[data-h3-nle-asset="${asset.assetId}"]`);
        await expect(card).toBeVisible();
        const insertResponse = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname.endsWith(
              "/h3-context/v1/authoring/action",
            ) &&
            (response.request().postDataJSON() as { action?: string })
              ?.action === "apply_timeline_transaction",
          { timeout: 60_000 },
        );
        await card.locator('[data-h3-nle-control="asset.insert"]').click();
        expect((await insertResponse).status()).toBe(200);
      }
      const assembled = await readHistory("assembled");
      const clips = [...assembled.authoring.clips].sort(
        (left, right) => left.startFrame - right.startFrame,
      );
      expect(clips).toHaveLength(CLIP_FIXTURES.length);
      expect(new Set(clips.map((clip) => clip.assetId)).size).toBe(
        CLIP_FIXTURES.length,
      );
      for (const clip of clips)
        expect(clip.durationFrames).toBe(CLIP_FIXTURES[0]!.frames);
      expect(clips[1]!.startFrame).toBe(
        clips[0]!.startFrame + clips[0]!.durationFrames,
      );
      const assembledFrames = clips.reduce(
        (total, clip) => total + clip.durationFrames,
        0,
      );
      expect(assembled.authoring.contentEndExclusive).toBe(
        clips[0]!.startFrame + assembledFrames,
      );

      // Preview: the monitor decodes a visible picture inside each clip.
      const monitorCanvas = overlay.locator(".h3-nle-monitor canvas");
      await expect(monitorCanvas).toHaveCount(1, { timeout: 60_000 });
      const pixels = () =>
        monitorCanvas.evaluate((canvas) => {
          const target = canvas as HTMLCanvasElement;
          const data = target
            .getContext("2d")!
            .getImageData(0, 0, target.width, target.height).data;
          let colors = 0;
          for (let index = 0; index < data.length; index += 64)
            if (data[index]! + data[index + 1]! + data[index + 2]! > 40)
              colors++;
          return colors;
        });
      const seek = overlay.locator('[data-h3-nle-control="transport.seek"]');
      await expect(seek).toHaveAttribute("aria-disabled", "false", {
        timeout: 60_000,
      });
      for (const clip of clips) {
        const frame = clip.startFrame + 12;
        await seekPlayhead(page, seek, frame);
        await expect(seek).toHaveAttribute("aria-valuenow", String(frame));
        await expect
          .poll(pixels, { timeout: 60_000 })
          .toBeGreaterThanOrEqual(MINIMUM_DECODED_PIXEL_SAMPLES);
      }

      // Leg E: the final render on this host. One render of the assembled timeline, its preview
      // and the download of the MP4, read back by job identifiers, digest and size.
      await openExportPanel(overlay);
      const render = overlay.locator('[data-h3-nle-region="render"]');
      await expect(render).toHaveAttribute("data-h3-nle-render", "available");
      await render
        .getByRole("button", { name: "Render final video", exact: true })
        .click();
      await expect(render.getByRole("status").first()).toHaveText(
        "Video ready",
        { timeout: RENDER_TIMEOUT_MS },
      );
      const succeeded = () =>
        renderStatuses.filter(
          (row) =>
            row.phase === "succeeded" &&
            row.workspace_handle === authoringHandle,
        );
      await expect.poll(() => succeeded().length).toBeGreaterThan(0);
      const rendered = succeeded().at(-1)!;
      expect(renderCreations).toHaveLength(1);
      expect(rendered.availability).toBe("available");
      expect(rendered.currency).toBe("current");
      expect(rendered.timeline_revision).toBe(
        assembled.authoring.timelineRevision,
      );
      const output = rendered.output!;
      // The render covers every assembled frame.
      expect(output.frame_count).toBeGreaterThanOrEqual(
        assembled.authoring.contentEndExclusive,
      );
      expect(leakedStrings(JSON.stringify(rendered), HOST_ROOT)).toEqual([]);

      await render
        .getByRole("button", { name: "Preview output", exact: true })
        .click();
      const video = render.getByLabel("Final video preview", { exact: true });
      await expect(video).toHaveAttribute("src", /^blob:/, { timeout: 90_000 });
      await expect
        .poll(
          () => video.evaluate((node) => (node as HTMLVideoElement).readyState),
          { timeout: 60_000 },
        )
        .toBeGreaterThanOrEqual(1);
      expect(
        await video.evaluate((node) => (node as HTMLVideoElement).duration),
      ).toBeCloseTo(output.frame_count / 24, 2);

      const downloading = page.waitForEvent("download", { timeout: 120_000 });
      await render
        .getByRole("link", { name: "Download original", exact: true })
        .click();
      const download = await downloading;
      expect(download.suggestedFilename()).toBe("authoring-final.mp4");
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
      await test.info().attach("linux-final-render-readback", {
        contentType: "application/json",
        body: JSON.stringify({
          job_handle: rendered.job_handle,
          output_handle: rendered.output_handle,
          output_fingerprint: output.output_fingerprint,
          byte_length: output.byte_length,
          frame_count: output.frame_count,
        }),
      });
    } finally {
      // Release what this row created, so the host keeps no workspace of the journey.
      const release = await postHostAction(
        page,
        "/h3-context/v1/authoring/action",
        encodeAuthoringAction("r6-authoring-release", "release_workspace", {
          workspace_handle: authoringHandle,
        }),
      );
      expect(release.status).toBe(204);
      const current = await postHostAction(
        page,
        "/h3-context/v1/production/action",
        encodeProductionAction("r6-production-read", "read_projection", {
          workspaceHandle: productionHandle,
        }),
      );
      expect(current.status).toBe(200);
      const productionRelease = await postHostAction(
        page,
        "/h3-context/v1/production/action",
        encodeProductionAction("r6-production-release", "release_workspace", {
          projection: decodeProductionWorkbenchProjection(current.body),
        }),
      );
      expect(productionRelease.status).toBe(204);
    }
  });
}
