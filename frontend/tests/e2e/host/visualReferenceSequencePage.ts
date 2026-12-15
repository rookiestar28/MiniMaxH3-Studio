import type { BrowserContext, Locator } from "@playwright/test";

import { expect, type Page } from "./fixture";
import {
  hostUrl,
  supportedHostQueueCounts,
  waitForHostGraphSettled,
} from "./environment";
import {
  unavailableTemplateVariant,
  VISUAL_TEMPLATE_PATH,
  visualContextOnlyPrompt,
  visualNativeSelection,
  visualReferenceFields,
  visualReferenceFieldsHold,
  visualTemplateVariant,
  type VisualSequenceRow,
  type VisualTemplateVariantObservation,
} from "./visualReferenceSequence";

type Media = Readonly<{ image: string | null; video: string | null }>;

const INTENT =
  "A synthetic colored geometric sculpture rotates slowly against a plain background.";

/**
 * Load the owned reference loaders onto the canvas before the sidebar opens, exactly as the accepted
 * sidebar route does: the picker lists the loaders it finds on the canvas when it mounts.
 */
export async function loadVisualSources(
  page: Page,
  row: VisualSequenceRow,
  media: Media,
): Promise<void> {
  if (
    (row.images === 1 &&
      (media.image === null || /[\r\n\0]/.test(media.image))) ||
    (row.videos === 1 && (media.video === null || /[\r\n\0]/.test(media.video)))
  )
    throw new Error("explicit scoped visual fixtures are required");
  await page.evaluate(
    async ({ image, video }) => {
      const prompt: Record<
        string,
        { class_type: string; inputs: Record<string, unknown> }
      > = {};
      if (image !== null)
        prompt["500"] = { class_type: "LoadImage", inputs: { image } };
      if (video !== null)
        prompt["600"] = { class_type: "LoadVideo", inputs: { file: video } };
      await (
        window as unknown as {
          comfyAPI: {
            app: {
              app: { loadApiJson(p: unknown, name: string): Promise<void> };
            };
          };
        }
      ).comfyAPI.app.app.loadApiJson(prompt, "visual-reference-sources");
    },
    {
      image: row.images === 1 ? media.image : null,
      video: row.videos === 1 ? media.video : null,
    },
  );
  await waitForHostGraphSettled(page);
}

/**
 * Prepare the canvas through the public sidebar route and read its compiled native source.
 * `/prompt` stays blocked while the sidebar prepares, so no native job can reach the host.
 *
 * The idea field's text reaches every compiled child prompt as its `summary`. GUARD: a caller that
 * generates a film passes the film's own text as `intent`; the default is the stock sentence of
 * the callers that never generate, and a film that carried it asked the model for a coloured
 * sculpture (the A11 review of the user-reference film, 2026-12-13).
 */
export async function prepareVisualCanvas(
  page: Page,
  shell: Locator,
  row: VisualSequenceRow,
  intent: string = INTENT,
) {
  await shell.getByLabel("Task mode").selectOption("ref2va");
  await shell.getByRole("textbox", { name: "Any good ideas?" }).fill(intent);
  await shell
    .getByRole("spinbutton", { name: "Clip duration (seconds)" })
    .fill("5");
  for (const [label, count] of [
    ["Reference images", row.images],
    ["Reference videos", row.videos],
  ] as const) {
    const select = shell.getByRole("combobox", { name: label, exact: true });
    for (let index = 0; index < count; index++) {
      await expect
        .poll(() => select.locator("option").count())
        .toBeGreaterThan(1);
      const id = await select.locator("option").last().getAttribute("value");
      if (!id) throw new Error("The ordered source choice is missing");
      await select.selectOption(id);
      if (label === "Reference videos" && index === 0)
        // The reference soundtrack stays out of every managed child.
        await shell
          .getByRole("combobox", {
            name: "Reference video soundtrack",
            exact: true,
          })
          .selectOption("excluded");
    }
  }
  let blockedQueues = 0;
  const refuseQueue = (route: import("@playwright/test").Route) => {
    blockedQueues++;
    return route.abort("blockedbyclient");
  };
  // CRITICAL: preparation is model-free. Refuse any browser queue before it can load weights.
  await page.route("**/prompt", refuseQueue);
  try {
    const submit = shell.locator('button[type="submit"]');
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              (
                window as unknown as {
                  comfyAPI: {
                    app: {
                      app: {
                        graph: {
                          serialize(): { nodes: Array<{ type: string }> };
                        };
                      };
                    };
                  };
                }
              ).comfyAPI.app.app.graph
                .serialize()
                .nodes.filter(
                  (node) =>
                    node.type ===
                    "comfyui_h3_context.H3Context.ReferenceRegistry",
                ).length,
          ),
        { timeout: 120_000 },
      )
      .toBe(1);
    expect(blockedQueues).toBe(0);
  } finally {
    await page.unroute("**/prompt", refuseQueue);
  }
  await waitForHostGraphSettled(page);
  const compiled = (await page.evaluate(
    async () =>
      (
        await (
          window as unknown as {
            comfyAPI: {
              app: { app: { graphToPrompt(): Promise<{ output: unknown }> } };
            };
          }
        ).comfyAPI.app.app.graphToPrompt()
      ).output,
  )) as unknown;
  const fields = visualReferenceFields(compiled, row);
  expect(visualReferenceFieldsHold(fields)).toBe(true);
  return { compiled, selection: visualNativeSelection(compiled), fields };
}

/** Execute only the Context chain of the prepared canvas; native generation stays a separate action. */
export async function runVisualContext(page: Page, compiled: unknown) {
  if (!hostUrl) throw new Error("supplied host is required");
  const { prompt, shellId } = visualContextOnlyPrompt(compiled);
  const promptId = await page.evaluate(async (body) => {
    const runtime = window as unknown as {
      comfyAPI: { api: { api: { clientId: string } } };
    };
    const response = await fetch("/prompt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        prompt: body,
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
        return (
          (await response.json())[promptId]?.outputs?.[shellId]
            ?.sidebar_workspace?.[0] !== undefined
        );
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

/** All plan authority comes from the same controls and reviewed typed rows available to users. */
export async function planVisualSequence(page: Page, row: VisualSequenceRow) {
  const section = page.locator("[data-h3-nle-planning-status]");
  await expect(section).toBeVisible({ timeout: 30_000 });
  const control = (name: string) =>
    section.locator(`[data-h3-nle-control="planning.${name}"]`);
  await control("target_seconds").fill(String(row.target));
  await control("policy").selectOption(row.policy);
  await expect(control("target_seconds")).toHaveValue(String(row.target));
  await expect(control("policy")).toHaveValue(row.policy);
  const [prepareRequest] = await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname.endsWith(
          "/h3-context/v1/production/planning/action",
        ) &&
        request.postDataJSON()?.action === "prepare_context",
      { timeout: 60_000 },
    ),
    control("prepare_context").click(),
  ]);
  const preparePayload = prepareRequest.postDataJSON()?.payload;
  expect(preparePayload?.target_seconds).toBe(row.target);
  expect(preparePayload?.policy).toBe(row.policy);
  await expect(section).toHaveAttribute(
    "data-h3-nle-planning-status",
    "prepared",
    { timeout: 60_000 },
  );
  await control("review_storyboard").click();
  let start = 0;
  for (const [index, seconds] of row.durations.entries()) {
    await control("add_row").click();
    const shot = section.locator(".h3-nle-storyboard > li").nth(index);
    await shot
      .locator('input[type="text"]')
      .fill("The synthetic sculpture rotates steadily.");
    await shot
      .locator('input[type="number"]')
      .nth(0)
      .fill(String(start * 1000));
    start += seconds;
    await shot
      .locator('input[type="number"]')
      .nth(1)
      .fill(String(start * 1000));
    await shot.locator('input[type="checkbox"]').check();
  }
  await control("admit_reviewed").click();
  await expect(control("propose")).toBeEnabled({ timeout: 30_000 });
  await control("propose").click();
  await expect(control("approve_import")).toBeEnabled({ timeout: 30_000 });
  // IMPORTANT: proposal code sentences also contain li; count only actual segments.
  await expect(
    section.locator('[data-h3-nle-region="proposal"] [data-h3-nle-segment]'),
  ).toHaveCount(row.durations.length);
  await expect(
    section.locator('[data-h3-nle-status="proposal-blockers"]'),
  ).toHaveCount(0);
  const holds = section.locator('[data-h3-nle-status="proposal-holds"]');
  await expect(holds).toHaveCount(1);
  // IMPORTANT: exact-plan qualification resolves only this hold at Start.
  await expect(holds).toHaveAttribute(
    "data-codes",
    "managed_execution_qualification_pending",
  );
  await control("approve_import").click();
  await expect(section).toHaveAttribute(
    "data-h3-nle-planning-status",
    "imported",
    { timeout: 30_000 },
  );
}

/**
 * Serve the pinned Ref2VA template to the page with the "Enable Lightning LoRA" default turned on.
 *
 * The product materializes every managed child from `/templates/<name>.json`, so this is the only
 * place a supplied-host row can obtain the acceleration LoRA and its 4 steps without a product
 * change. The host's own body is read first, outside every route and before any page, canvas or
 * queue exists; a body that is not the frozen original, or whose variant differs by more than one
 * value, is refused and the page never receives it. The host's file is never written.
 */
export async function installVisualTemplateVariant(
  page: Page,
  context: BrowserContext,
  expectedSHA256: string,
) {
  if (!hostUrl) throw new Error("supplied host is required");
  const counts = { requests: 0, served: 0, refused: 0 };
  const read = await page.request.get(
    new URL(VISUAL_TEMPLATE_PATH, hostUrl).href,
  );
  const preflight =
    read.status() === 200
      ? visualTemplateVariant(await read.body(), expectedSHA256).observation
      : unavailableTemplateVariant();
  // The first refusal is kept, so a later good response cannot hide it.
  let refusal: VisualTemplateVariantObservation | null =
    preflight.status === "applied" ? null : preflight;
  if (refusal === null)
    await context.route(
      (url) => url.pathname.endsWith(VISUAL_TEMPLATE_PATH),
      async (route) => {
        counts.requests += 1;
        try {
          if (route.request().method() !== "GET") {
            await route.continue();
            return;
          }
          const real = await route.fetch();
          const outcome =
            real.status() === 200
              ? visualTemplateVariant(await real.body(), expectedSHA256)
              : { observation: unavailableTemplateVariant(), body: null };
          if (outcome.body === null) {
            counts.refused += 1;
            refusal ??= outcome.observation;
            await route.abort("blockedbyclient");
            return;
          }
          counts.served += 1;
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: { "Cache-Control": "no-store" },
            body: outcome.body,
          });
        } catch {
          counts.refused += 1;
          refusal ??= unavailableTemplateVariant();
          await route.abort("failed").catch(() => undefined);
        }
      },
    );
  return {
    /** The status read before the page opened; anything but `applied` stops the row. */
    preflight,
    report: () => ({ ...(refusal ?? preflight), ...counts }),
  };
}
