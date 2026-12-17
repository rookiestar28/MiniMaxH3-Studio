import { expect, test, type Page } from "../fixtures/h3Page";

// The browser's own leave prompt, asked only while something typed is in no saved file.
// The managed-entry harness runs the real `src/entry.tsx`, so the persistence session is the
// product's own; the harness answers the project export.

test.beforeEach(async ({ page }) => {
  // A native save dialog cannot be driven, so the picker is stubbed. It must exist before the app.
  await page.addInitScript(() => {
    Object.assign(window, {
      __h3HarnessProjectExport: true,
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async () => undefined,
          close: async () => undefined,
        }),
      }),
    });
  });
  await page.goto("/?mode=managed-entry");
  await openProduction(page);
});

async function openProduction(page: Page) {
  const sidebar = page.locator("#managed-entry-sidebar");
  await expect(
    sidebar.locator('[data-shell-status="interactive"]'),
  ).toBeVisible();
  // Also the user gesture without which a browser never shows the prompt.
  await sidebar
    .getByRole("navigation", { name: "H3 Context pages" })
    .getByRole("button", { name: "Production" })
    .click();
}

async function reloadAsks(page: Page): Promise<boolean> {
  const asked: string[] = [];
  const accept = (dialog: import("@playwright/test").Dialog) => {
    asked.push(dialog.type());
    void dialog.accept();
  };
  page.on("dialog", accept);
  await page.reload();
  page.off("dialog", accept);
  await openProduction(page);
  return asked.includes("beforeunload");
}

const title = (page: Page) =>
  page.getByRole("textbox", { name: "Project title" });

for (const save of ["Save project", "Download project"]) {
  test(`asks before a reload only until "${save}"`, async ({ page }) => {
    expect(await reloadAsks(page)).toBe(false);

    await title(page).fill("Synthetic title");
    expect(await reloadAsks(page)).toBe(true);

    await title(page).fill("Synthetic title");
    await page.getByRole("button", { name: save }).click();
    await expect(page.locator("[data-h3-project-status]")).toHaveAttribute(
      "data-h3-project-status",
      /^(saved|download)$/,
    );
    expect(await reloadAsks(page)).toBe(false);
  });
}
