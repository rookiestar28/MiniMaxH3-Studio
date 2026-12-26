import { test, expect, type Page } from "@playwright/test";

import type {} from "../../../e2e/nlePlannedProject";

// A text-only film is planned into a Production project that already holds a generation, and the
// import is refused. The journey clicks the real planning controls (the real session, the real
// planning section) against scripted in-page clients, and reads what the session sent and how
// many reference pictures it queued. Assertions measure no time: every wait is on a state.

const control = (page: Page, id: string) =>
  page.locator(`[data-h3-nle-control="${id}"]`);

async function planUpToApprove(page: Page) {
  const status = page.locator("[data-h3-nle-planning-status]");
  await control(page, "planning.prepare_context").click();
  await expect(status).toHaveAttribute(
    "data-h3-nle-planning-status",
    "prepared",
  );
  await control(page, "planning.admit_canonical").click();
  await expect(status).toHaveAttribute(
    "data-h3-nle-planning-status",
    "admitted",
  );
  await control(page, "planning.propose").click();
  await expect(status).toHaveAttribute(
    "data-h3-nle-planning-status",
    "proposed",
  );
  return status;
}

const snapshot = (page: Page) =>
  page.evaluate(() => window.plannedProjectHarness.snapshot());

test("a plan refused by a populated project makes no picture, and the new project is planned again", async ({
  page,
}) => {
  await page.goto("/nlePlannedProject.html");
  await page.waitForFunction(() => window.plannedProjectHarness !== undefined);
  const status = await planUpToApprove(page);
  const error = page.locator('[data-h3-nle-status="planning-error"]');
  await expect(error).toHaveCount(0);

  await test.step("the populated project refuses the plan before any picture", async () => {
    await control(page, "planning.approve_import").click();
    await expect(error).toHaveAttribute(
      "data-code",
      "planning_requires_empty_project",
    );
    const refused = await snapshot(page);
    expect(refused.pictures).toBe(0);
    expect(refused.reads).toBe(1);
    expect(refused.calls.map((call) => call.action)).toEqual([
      "prepare_context",
      "admit_storyboard",
      "propose",
    ]);
    await expect(control(page, "planning.create_project")).toBeVisible();
  });

  await test.step("Create planned project lands on a ready proposal in the new project", async () => {
    await control(page, "planning.create_project").click();
    await expect(status).toHaveAttribute(
      "data-h3-nle-planning-status",
      "proposed",
    );
    // The refusal notice and the button that answered it are gone.
    await expect(error).toHaveCount(0);
    await expect(control(page, "planning.create_project")).toHaveCount(0);
    const replayed = await snapshot(page);
    expect(replayed.projectHandle).toBe(replayed.newProjectHandle);
    expect(replayed.segments).toBeGreaterThan(0);
    expect(replayed.pictures).toBe(0);
    expect(replayed.calls.slice(3).map((call) => call.action)).toEqual([
      "prepare_context",
      "admit_storyboard",
      "propose",
    ]);
    for (const call of replayed.calls.slice(3))
      expect(call.workspaceHandle).toBe(replayed.newProjectHandle);
  });

  await test.step("one Approve makes the one picture and imports into the new project", async () => {
    await control(page, "planning.approve_import").click();
    await expect(status).toHaveAttribute(
      "data-h3-nle-planning-status",
      "imported",
    );
    const done = await snapshot(page);
    expect(done.pictures).toBe(1);
    const imports = done.calls.filter((call) => call.action === "import_plan");
    expect(imports).toHaveLength(1);
    expect(imports[0]?.workspaceHandle).toBe(done.newProjectHandle);
    await expect(error).toHaveCount(0);
  });
});

test("a read that does not say leaves the old order: one picture, then the server's refusal", async ({
  page,
}) => {
  await page.goto("/nlePlannedProject.html?members=unknown");
  await page.waitForFunction(() => window.plannedProjectHarness !== undefined);
  const status = await planUpToApprove(page);
  const error = page.locator('[data-h3-nle-status="planning-error"]');

  await control(page, "planning.approve_import").click();
  await expect(error).toHaveAttribute(
    "data-code",
    "planning_requires_empty_project",
  );
  expect((await snapshot(page)).pictures).toBe(1);

  await control(page, "planning.create_project").click();
  await expect(status).toHaveAttribute(
    "data-h3-nle-planning-status",
    "proposed",
  );
  await control(page, "planning.approve_import").click();
  await expect(status).toHaveAttribute(
    "data-h3-nle-planning-status",
    "imported",
  );
  // The new project made its own picture: the cost the server's refusal always had.
  expect((await snapshot(page)).pictures).toBe(2);
});
