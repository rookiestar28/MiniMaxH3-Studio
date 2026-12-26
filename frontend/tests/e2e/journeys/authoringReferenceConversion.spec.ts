import { expect, test, type Page, type Route } from "@playwright/test";

import {
  expectImportBootstrap,
  startImportFixture,
  type ImportFixture,
} from "../helpers/nleImportFixture";
import { shellSurface } from "../helpers/nleShell";

// A reference video that needs conversion is not converted inside the request. The first
// initialization answers the typed refusal, the editor shows the conversion job's progress with
// one Cancel, and either the job finishes and the editor initializes once more, or Cancel returns
// it to where it was. The job routes are answered here; the real session, client and views run.

test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });

const JOB = `arc_${"A".repeat(22)}`;
const PREPARING = "[data-h3-nle-preparing]";
const IMPORT_BUTTON = '[data-h3-nle-control="asset.import_production"]';

let fixture: ImportFixture | undefined;

test.afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

type Script = {
  creates: number;
  cancels: number;
  workspace: string;
  state: "running" | "succeeded" | "cancelled";
  progress: number;
};

function status(script: Script) {
  return {
    schema: "h3.authoring.reference_conversion_status.v1",
    job_handle: JOB,
    workspace_handle: script.workspace,
    state: script.state,
    progress_bp: script.state === "succeeded" ? 10_000 : script.progress,
    sources_done: script.state === "succeeded" ? 1 : 0,
    sources_total: 1,
    code: null,
  };
}

async function answerJobRoutes(page: Page, script: Script): Promise<void> {
  await page.route(
    "**/h3-context/v1/authoring/reference-conversion**",
    async (route: Route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === "POST" && url.pathname.endsWith("/cancel")) {
        script.cancels += 1;
        script.state = "cancelled";
      } else if (request.method() === "POST") {
        script.creates += 1;
        script.workspace = String(request.postDataJSON().workspace_handle);
      }
      await route.fulfill({ status: 200, json: status(script) });
    },
  );
}

async function openConvertingShell(page: Page): Promise<ImportFixture> {
  let initializations = 0;
  const opened = await startImportFixture(page, {
    refuseAuthoring: (_index, action) => {
      if (action !== "initialize_timeline_history") return null;
      initializations += 1;
      return initializations === 1
        ? { status: 422, code: "reference_conversion_required" }
        : null;
    },
  });
  await page.goto(
    "/nleShell.html?import=1&target=absent&importMedia=synthetic",
  );
  try {
    await expectImportBootstrap(opened);
  } catch (error) {
    await opened.close();
    throw error;
  }
  await page.getByRole("button", { name: "Open full editor" }).click();
  await expect(page.locator(shellSurface)).toBeVisible();
  // The first history initialization follows the import of the Production selection.
  await page.locator('[data-h3-nle-pane="assets"]').click();
  await page.locator(IMPORT_BUTTON).click();
  return opened;
}

test("a reference that needs conversion shows progress, then initializes once more", async ({
  page,
}) => {
  const script: Script = {
    creates: 0,
    cancels: 0,
    workspace: "",
    state: "running",
    progress: 4200,
  };
  await answerJobRoutes(page, script);
  fixture = await openConvertingShell(page);
  await expect(page.locator(PREPARING)).toBeVisible();
  await expect(page.locator(PREPARING)).toHaveAttribute(
    "data-h3-nle-preparing-bp",
    "4200",
  );
  await expect(page.locator(PREPARING).getByRole("status")).toContainText(
    "42%",
  );
  script.state = "succeeded";
  await expect(page.locator(PREPARING)).toHaveCount(0);
  expect(script.creates).toBe(1);
  expect(
    fixture.authoringActions.filter(
      (action) => action === "initialize_timeline_history",
    ),
  ).toHaveLength(2);
});

test("Cancel returns the editor to where it was without a second initialization", async ({
  page,
}) => {
  const script: Script = {
    creates: 0,
    cancels: 0,
    workspace: "",
    state: "running",
    progress: 1500,
  };
  await answerJobRoutes(page, script);
  fixture = await openConvertingShell(page);
  await expect(page.locator(PREPARING)).toBeVisible();
  await page
    .locator('[data-h3-nle-action="cancel-reference-conversion"]')
    .click();
  await expect(page.locator(PREPARING)).toHaveCount(0);
  expect(script.cancels).toBe(1);
  expect(
    fixture.authoringActions.filter(
      (action) => action === "initialize_timeline_history",
    ),
  ).toHaveLength(1);
});
