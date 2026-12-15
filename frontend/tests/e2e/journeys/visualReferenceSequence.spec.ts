import { expect, test, type Page } from "@playwright/test";
import type { snapshot as visualSnapshot } from "../../../e2e/visualSequence";

// A hermetic journey over the real production child resolver, App Mode controller and serial
// runner. The native host, the queue and every media source are synthetic; the page exposes only
// closed counters.
const rows = [
  ["image", "image", false],
  ["video", "video", false],
  ["image+video", "image,video", false],
  ["cropped image+video", "image,video", true],
] as const;

async function snapshot(
  page: Page,
): Promise<ReturnType<typeof visualSnapshot>> {
  return page.evaluate(() => window.h3VisualSequence.snapshot());
}

test.afterEach(async ({ page }, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    const diagnostic = JSON.stringify(await snapshot(page));
    console.log("VISUAL_BRIDGE_DIAGNOSTIC " + diagnostic);
    await testInfo.attach("visual-bridge-content-free", {
      body: diagnostic,
      contentType: "application/json",
    });
  }
});

for (const [label, set, cropped] of rows) {
  const kinds = set.split(",");
  const images = kinds.filter((kind) => kind === "image").length;
  const videos = kinds.filter((kind) => kind === "video").length;
  test(`visual ${label} chain carries the whole retained set on every child`, async ({
    page,
  }) => {
    await page.goto(`/visualSequence.html?set=${set}&crop=${cropped}`);
    await expect(page.locator("#status")).toHaveText("idle");
    expect((await snapshot(page)).queues).toBe(0);
    await page
      .getByRole("button", { name: "Generate approved sequence" })
      .click();
    await expect(page.locator("#status")).toHaveText("active");
    const first = await snapshot(page);
    expect(first.queues).toBe(1);
    expect(first.reads).toBe(1);
    expect(first.observations).toBe(kinds.length);
    await page.getByRole("button", { name: "Complete current child" }).click();
    await expect.poll(async () => (await snapshot(page)).queues).toBe(2);
    const second = await snapshot(page);
    expect(second.childModes).toEqual(["ref2va", "ref2va"]);
    // Each child renews one receipt per retained row, so no receipt is ever reused.
    expect(second.observations).toBe(2 * kinds.length);
    expect(second.imageObservations).toBe(2 * images);
    expect(second.videoObservations).toBe(2 * videos);
    expect(second.uniqueReceiptCount).toBe(2 * kinds.length);
    expect(second.bindCounts).toEqual([kinds.length, 2 * kinds.length]);
    expect(second.writes).toBe(2);
    expect(second.reads).toBe(2);
    expect(second.lastFailure).toBeNull();
    for (const classes of second.queuedClasses) {
      expect(classes.LoadImage ?? 0).toBe(images);
      expect(classes.LoadVideo ?? 0).toBe(videos);
      expect(classes.ImageCropV2 ?? 0).toBe(cropped ? images : 0);
      expect(classes.LoadAudio ?? 0).toBe(0);
    }
    // A reference soundtrack or reference audio never reaches either queued child.
    expect(second.queuedAudio).toEqual([false, false]);
    expect(second.actions.indexOf("child:release_sequence")).toBeLessThan(
      second.actions.indexOf("parent:record_terminal"),
    );
    await page.getByRole("button", { name: "Complete current child" }).click();
    await expect(page.locator("#status")).toHaveText("succeeded");
    expect((await snapshot(page)).queues).toBe(2);
  });
}

// A retained source that changed, or that the host can no longer read, stops the sequence before the
// later child binds, writes or queues anything, and the parent pauses with the typed reason.
for (const [defect, label, set, button, code] of [
  [
    "changed",
    "image",
    "image",
    "Change image source identity",
    "sequence_media_changed",
  ],
  [
    "changed",
    "video",
    "video",
    "Change video source identity",
    "sequence_media_changed",
  ],
  [
    "changed",
    "image of an image+video set",
    "image,video",
    "Change image source identity",
    "sequence_media_changed",
  ],
  [
    "changed",
    "video of an image+video set",
    "image,video",
    "Change video source identity",
    "sequence_media_changed",
  ],
  [
    "gone",
    "image",
    "image",
    "Remove image source",
    "sequence_media_unavailable",
  ],
  [
    "gone",
    "video",
    "video",
    "Remove video source",
    "sequence_media_unavailable",
  ],
  [
    "gone",
    "image of an image+video set",
    "image,video",
    "Remove image source",
    "sequence_media_unavailable",
  ],
  [
    "gone",
    "video of an image+video set",
    "image,video",
    "Remove video source",
    "sequence_media_unavailable",
  ],
] as const) {
  test(`a ${defect} retained ${label} between children refuses before bind write queue`, async ({
    page,
  }) => {
    await page.goto(`/visualSequence.html?set=${set}&crop=false`);
    await page
      .getByRole("button", { name: "Generate approved sequence" })
      .click();
    await expect(page.locator("#status")).toHaveText("active");
    const first = await snapshot(page);
    await page.getByRole("button", { name: button }).click();
    await page.getByRole("button", { name: "Complete current child" }).click();
    await expect(page.locator("#status")).toHaveText("failed");
    const stopped = await snapshot(page);
    expect(stopped.lastFailure).toBe(code);
    expect(stopped.runner.parentState).toBe("paused_failure");
    expect(stopped.reads).toBe(2);
    expect(stopped.starts).toBe(2);
    expect(stopped.queues).toBe(first.queues);
    expect(stopped.writes).toBe(first.writes);
    expect(stopped.bindCounts).toEqual(first.bindCounts);
    expect(
      stopped.actions.filter(
        (action) => action === "parent:fail_prepared_child",
      ),
    ).toHaveLength(1);
  });
}
