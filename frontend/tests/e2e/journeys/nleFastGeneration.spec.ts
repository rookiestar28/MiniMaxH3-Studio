import { expect, test, type Page } from "@playwright/test";

import type {} from "../../../e2e/nleSequence";

//  gate A6 and the managed half of gate A4, in the browser. The page is the real NLE workspace
// session, the real serial runner and the real Start decision; only the host's answers are injected:
// the stored setting through the real settings adapter, and what the host says about the plan's task-mode
// family. Each journey follows the Production flow to the Start click and reads what the workspace shows
// and what the backend double was authorized with, so a line that only looked right, or an authorization
// that disagreed with it, fails.

const SEQUENCE = '[data-h3-nle-region="sequence"]';

async function startSequence(page: Page, variant: string) {
  await page.goto(`/nleSequence.html?fast=${variant}`);
  const scoped = (id: string) =>
    id === "readiness.request"
      ? `${SEQUENCE} [data-h3-nle-control="${id}"]`
      : `[data-h3-nle-control="${id}"]`;
  const activate = async (id: string) => {
    const control = page.locator(scoped(id));
    await expect(control).toBeEnabled();
    await control.focus();
    await page.keyboard.press("Enter");
  };
  await page
    .locator('[data-h3-nle-control="planning.target_seconds"]')
    .fill("20");
  await activate("planning.prepare_context");
  await activate("planning.review_storyboard");
  await activate("planning.add_row");
  await page
    .locator('[data-h3-nle-region="storyboard-review"] input[type="text"]')
    .fill("A blue sphere turns.");
  await activate("planning.admit_reviewed");
  await activate("planning.propose");
  await activate("planning.approve_import");
  await activate("readiness.request");
  // Nothing is decided before Start: the line renders nothing until a Start has.
  await expect(
    page.locator('[data-h3-nle-status="fast-generation"]'),
  ).toHaveCount(0);
  await activate("sequence.start");
  await activate("sequence.replace_confirm");
  await expect(page.locator('[data-h3-nle-status="sequence"]')).toHaveAttribute(
    "data-state",
    "detach_ready",
  );
}

const authorized = (page: Page) =>
  page.evaluate(
    () => window.nleSequenceHarness.snapshot().engine.authorizedAcceleration,
  );

const queued = (page: Page) =>
  page.evaluate(() => window.nleSequenceHarness.snapshot().engine.queueCalls);

test("a managed Start with fast generation on authorizes the stored steps and says so", async ({
  page,
}) => {
  await startSequence(page, "on");
  expect(await authorized(page)).toEqual({
    image_to_video: { mode: "lightning", steps: 6 },
  });
  await expect(
    page.locator('[data-h3-nle-status="fast-generation"]'),
  ).toHaveAttribute("data-h3-fast-generation", "on");
  await expect(
    page.locator('[data-h3-nle-status="fast-generation"]'),
  ).toHaveText("Fast generation: 6 steps");
  await expect(
    page.locator('[data-h3-nle-status="fast-generation-notice"]'),
  ).toHaveCount(0);
  expect(await queued(page)).toBe(1);
});

test("a managed Start with fast generation off authorizes standard and shows no notice", async ({
  page,
}) => {
  await startSequence(page, "off");
  expect(await authorized(page)).toEqual({
    image_to_video: { mode: "standard", steps: 20 },
  });
  await expect(
    page.locator('[data-h3-nle-status="fast-generation"]'),
  ).toHaveAttribute("data-h3-fast-generation", "off");
  await expect(
    page.locator('[data-h3-nle-status="fast-generation"]'),
  ).toHaveAttribute("data-h3-steps", "20");
  await expect(
    page.locator('[data-h3-nle-status="fast-generation-notice"]'),
  ).toHaveCount(0);
  expect(await queued(page)).toBe(1);
});

for (const [variant, notice] of [
  ["lora_missing", "fast_generation_lora_missing"],
  ["no_switch", "fast_generation_unavailable"],
] as const) {
  test(`a managed Start whose host cannot supply fast generation (${variant}) still starts, authorizes standard and names why`, async ({
    page,
  }) => {
    await startSequence(page, variant);
    // Start stayed enabled and went ahead: the sequence is running its first child.
    expect(await queued(page)).toBe(1);
    expect(await authorized(page)).toEqual({
      image_to_video: { mode: "standard", steps: 20 },
    });
    await expect(
      page.locator('[data-h3-nle-status="fast-generation"]'),
    ).toHaveAttribute("data-h3-fast-generation", "unavailable");
    if (notice === "fast_generation_unavailable") {
      // A template without the switch runs its own count: the line says so and states none.
      await expect(
        page.locator('[data-h3-nle-status="fast-generation"]'),
      ).toHaveText("Fast generation: unavailable, the template's own steps");
      await expect(
        page.locator('[data-h3-nle-status="fast-generation"]'),
      ).not.toHaveAttribute("data-h3-steps");
      await expect(
        page.locator('[data-h3-nle-status="fast-generation-notice"]'),
      ).toHaveCount(0);
      return;
    }
    await expect(
      page.locator('[data-h3-nle-status="fast-generation"]'),
    ).toHaveAttribute("data-h3-steps", "20");
    await expect(
      page.locator('[data-h3-nle-status="fast-generation-notice"]'),
    ).toHaveAttribute("data-code", notice);
    await expect(
      page.locator('[data-h3-nle-status="fast-generation-notice"]'),
    ).not.toHaveText("");
  });
}
