import { expect, test, type Page } from "../fixtures/h3Page";

//  gate A6, single clip, in the browser. The page is the real Sidebar over the real controller;
// only the host's profile and queue are synthetic. Each journey reads what the Sidebar shows before the
// click and after it, and that Execute stayed enabled throughout, so a line that only looked right, or
// a notice that turned into a refusal, fails.

const SUBMIT = '[data-h3-focus-key="app-submit"]';
const LINE = "[data-h3-fast-generation]:not([data-h3-fast-generation-notice])";
const NOTICE = "[data-h3-fast-generation-notice]";

async function queueCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          h3ManagedEntryHarness: { snapshot(): { queueCount: number } };
        }
      ).h3ManagedEntryHarness.snapshot().queueCount,
  );
}

async function fillIntent(page: Page) {
  await page
    .getByRole("textbox", { name: "Any good ideas?" })
    .fill("A synthetic eight-second managed H3 browser journey.");
  await page
    .getByRole("spinbutton", { name: "Clip duration (seconds)" })
    .fill("8");
}

test("the default status line says fast generation is on, with no notice, and Execute is enabled", async ({
  page,
}) => {
  await page.goto("/?mode=managed-entry&initialGraph=empty");
  await fillIntent(page);
  await expect(page.locator(LINE)).toHaveAttribute(
    "data-h3-fast-generation",
    "on",
  );
  await expect(page.locator(LINE)).toHaveText("Fast generation: 8 steps");
  await expect(page.locator(NOTICE)).toHaveCount(0);
  await expect(page.locator(SUBMIT)).toBeEnabled();
});

test("a host without the Lightning LoRA is named before Start and still lets Execute run", async ({
  page,
}) => {
  await page.goto(
    "/?mode=managed-entry&initialGraph=empty&generationProfile=turbo_absent",
  );
  await fillIntent(page);
  await expect(page.locator(LINE)).toHaveAttribute(
    "data-h3-fast-generation",
    "unavailable",
  );
  await expect(page.locator(LINE)).toHaveText(
    "Fast generation: unavailable, 20 steps",
  );
  await expect(page.locator(NOTICE)).toHaveAttribute(
    "data-h3-fast-generation-notice",
    "fast_generation_lora_missing",
  );
  await expect(page.locator(NOTICE)).toHaveText(
    "The Lightning LoRA for this mode was not found, so this run uses normal mode at the normal-mode step count. Download the LoRA, or change the steps.",
  );
  // A notice is information, never a gate: Execute is enabled and the run goes ahead. On an empty
  // graph the first click prepares the canvas and the second queues it, so both are taken.
  await expect(page.locator(SUBMIT)).toBeEnabled();
  expect(await queueCount(page)).toBe(0);
  await page.locator(SUBMIT).click();
  await expect(
    page.getByText("Canvas ready. Check its settings, then queue manually."),
  ).toBeVisible();
  expect(await queueCount(page)).toBe(0);
  await expect(page.locator(SUBMIT)).toBeEnabled();
  await page.locator(SUBMIT).click();
  await expect.poll(() => queueCount(page)).toBe(1);
  await expect(
    page.locator('[data-app-mode-phase="generating"]'),
  ).toBeVisible();
});

test("a run that finds no Lightning switch reports that outcome in place of the line's prediction", async ({
  page,
}) => {
  // The synthetic template has no switch, so the run's own outcome is "unavailable", and it replaces
  // the "LoRA missing" notice the line predicted before the click: the structure is named before
  // the file, because installing the file cannot enable a switch the template does not have. The
  // route reports its outcome when it prepares the canvas, before anything is queued.
  await page.goto(
    "/?mode=managed-entry&initialGraph=empty&generationProfile=turbo_absent",
  );
  await fillIntent(page);
  await expect(page.locator(NOTICE)).toHaveAttribute(
    "data-h3-fast-generation-notice",
    "fast_generation_lora_missing",
  );
  await page.locator(SUBMIT).click();
  await expect(
    page.getByText("Canvas ready. Check its settings, then queue manually."),
  ).toBeVisible();
  expect(await queueCount(page)).toBe(0);
  await expect(page.locator(NOTICE)).toHaveAttribute(
    "data-h3-fast-generation-notice",
    "fast_generation_unavailable",
  );
  await expect(page.locator(NOTICE)).toHaveText(
    "This workflow template has no fast generation switch, so the run uses the template's own steps. Update the templates to enable it.",
  );
  // Still information: the prepared canvas can be queued.
  await expect(page.locator(SUBMIT)).toBeEnabled();
});
