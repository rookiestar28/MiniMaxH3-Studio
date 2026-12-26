import { expect, test } from "@playwright/test";

import {
  expectImportBootstrap,
  startImportFixture,
  type ImportFixture,
} from "../helpers/nleImportFixture";
import { shellSnapshot, shellSurface } from "../helpers/nleShell";

// A refused clip-editor action tells the user why. The integrated shell runs the real session and
// the real action client over the Python fixture; one authoring call is answered with the typed
// refusal body the route publishes, and the visible status names the reason in plain words.

test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });

const STATUS = '[data-h3-nle-status="timeline"]';

let fixture: ImportFixture | undefined;

test.afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

async function openRefusingShell(
  page: import("@playwright/test").Page,
  code: string,
  status: number,
): Promise<ImportFixture> {
  const opened = await startImportFixture(page, {
    refuseAuthoring: (_index, action) =>
      action === "apply_timeline_transaction" ? { status, code } : null,
  });
  await page.goto("/nleShell.html?import=1&target=ready&importMedia=synthetic");
  try {
    await expectImportBootstrap(opened);
  } catch (error) {
    await opened.close();
    throw error;
  }
  // The harness page carries its own launcher; the sidebar launcher exists only after the
  // Production stage, which this journey does not need.
  await page.getByRole("button", { name: "Open full editor" }).click();
  await expect(page.locator(shellSurface)).toBeVisible();
  return opened;
}

const CREATE_TRACK = [
  {
    kind: "create_track" as const,
    payload: { track_id: "refused-track", kind: "video_overlay", order: 0 },
  },
];

test("a refused edit says why in the save status, and nothing was applied", async ({
  page,
}) => {
  fixture = await openRefusingShell(page, "source_unsupported", 422);
  const before = await shellSnapshot(page);
  await page.evaluate(
    (commands) => window.nleShellHarness.applyTimelineCommands(commands),
    CREATE_TRACK,
  );
  await expect(page.locator(STATUS)).toHaveAttribute(
    "data-h3-nle-save-state",
    "failed",
  );
  await expect(page.locator(STATUS)).toHaveText(
    "The editor cannot use one of the videos or images, so nothing was changed. Choose another file or convert it to a common format, then try again.",
  );
  const after = await shellSnapshot(page);
  expect(after.authoringStateV2?.timelineRevision).toBe(
    before.authoringStateV2?.timelineRevision,
  );
  expect(fixture.transactions).toHaveLength(1);
});

test("a refused edit whose body names no known reason keeps the general sentence", async ({
  page,
}) => {
  fixture = await openRefusingShell(page, "refusal_unclassified", 422);
  await page.evaluate(
    (commands) => window.nleShellHarness.applyTimelineCommands(commands),
    CREATE_TRACK,
  );
  await expect(page.locator(STATUS)).toHaveAttribute(
    "data-h3-nle-save-state",
    "failed",
  );
  await expect(page.locator(STATUS)).toHaveText(
    "The editor request did not complete. The last confirmed timeline is shown.",
  );
});
