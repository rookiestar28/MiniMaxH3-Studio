import { expect, test, type Page } from "@playwright/test";
import type { snapshot as frameSnapshot } from "../../../e2e/frameSequence";
import type { snapshot as visualSnapshot } from "../../../e2e/visualSequence";
import {
  LIGHTNING_NODE_IDS,
  turboLoaderId,
} from "../../support/fastGenerationTemplateFixture";

//  gate A4, managed sequences, in the browser. The pages are the real production child resolver,
// App Mode controller and serial runner over a hermetic host: the sequence is authorized as lightning
// at a chosen step count, each child's template carries the Lightning switch and a direct turbo loader,
// and the queue double compiles what the controller produced. Each journey reads the compiled canvas of
// every queued child, not only the value the harness echoed, so a child that carried the right number
// and ran the wrong path fails. Where the host cannot honour the authorization, the same page is run
// with a template that lacks the structure or a host that lacks the LoRA, and the child must be refused
// before anything is queued: it never falls back to full steps under a lightning authorization.

const STEPS = 3;

type Family = "image_to_video" | "reference_to_video";

/** What a queued child's compiled canvas must show for a lightning run of `steps`. */
function expectLightning(
  read: ReturnType<typeof frameSnapshot>["queuedLightning"][number],
  family: Family,
  steps: number,
) {
  const guider = read.guiders.find(
    (row) => row.id === String(LIGHTNING_NODE_IDS.guider),
  );
  const scheduler = read.schedulers.find(
    (row) => row.id === String(LIGHTNING_NODE_IDS.scheduler),
  );
  expect(
    guider,
    "the template's guider is in the compiled prompt",
  ).toBeDefined();
  expect(
    scheduler,
    "the template's scheduler is in the compiled prompt",
  ).toBeDefined();
  // The turbo loader is on the guider's model path, and the path is known to its end.
  expect(guider!.resolved).toBe(true);
  expect(guider!.loras).toEqual([String(turboLoaderId(family))]);
  // The scheduler takes the fast step value, not the template's full-step value.
  expect(scheduler!.steps).toBe(steps);
}

async function frame(page: Page): Promise<ReturnType<typeof frameSnapshot>> {
  return page.evaluate(() => window.h3FrameSequence.snapshot());
}

async function visual(page: Page): Promise<ReturnType<typeof visualSnapshot>> {
  return page.evaluate(() => window.h3VisualSequence.snapshot());
}

// The child modes a frame parent runs, in order. `i2va` and `l2va` each include a `t2va` child, which
// loads the text-to-video template and not the parent's own: the case a parent-level echo alone would
// miss, so the journey names the modes it read as well as the compiled canvas of each.
for (const [task, modes] of [
  ["i2va", ["i2va", "t2va"]],
  ["l2va", ["t2va", "l2va"]],
  ["fl2va", ["i2va", "l2va"]],
] as const) {
  test(`frame ${task} chain runs every child on the Lightning path at the authorized steps`, async ({
    page,
  }) => {
    await page.goto(
      `/frameSequence.html?task=${task}&crop=false&fast=lightning&steps=${STEPS}`,
    );
    await expect(page.locator("#status")).toHaveText("idle");
    await page
      .getByRole("button", { name: "Generate approved sequence" })
      .click();
    await expect(page.locator("#status")).toHaveText("active");
    const first = await frame(page);
    expect(first.authorizedAcceleration).toEqual({
      image_to_video: { mode: "lightning", steps: STEPS },
    });
    expect(first.queues).toBe(1);
    expect(first.queuedLightning).toHaveLength(1);
    expectLightning(first.queuedLightning[0]!, "image_to_video", STEPS);
    await page.getByRole("button", { name: "Complete current child" }).click();
    await expect.poll(async () => (await frame(page)).queues).toBe(2);
    const second = await frame(page);
    expect(second.queuedLightning).toHaveLength(2);
    expect(second.childModes).toEqual(modes);
    // The second child reads the authorization, never the live setting, so it matches the first.
    expectLightning(second.queuedLightning[1]!, "image_to_video", STEPS);
    expect(second.authorizedAcceleration).toEqual(first.authorizedAcceleration);
  });
}

for (const [label, set] of [
  ["image", "image"],
  ["video", "video"],
  ["image+video", "image,video"],
] as const) {
  test(`visual ${label} chain runs every child on the Lightning path at the authorized steps`, async ({
    page,
  }) => {
    await page.goto(
      `/visualSequence.html?set=${set}&crop=false&fast=lightning&steps=${STEPS}`,
    );
    await expect(page.locator("#status")).toHaveText("idle");
    await page
      .getByRole("button", { name: "Generate approved sequence" })
      .click();
    await expect(page.locator("#status")).toHaveText("active");
    const first = await visual(page);
    expect(first.authorizedAcceleration).toEqual({
      reference_to_video: { mode: "lightning", steps: STEPS },
    });
    expect(first.queues).toBe(1);
    expect(first.queuedLightning).toHaveLength(1);
    expectLightning(first.queuedLightning[0]!, "reference_to_video", STEPS);
    await page.getByRole("button", { name: "Complete current child" }).click();
    await expect.poll(async () => (await visual(page)).queues).toBe(2);
    const second = await visual(page);
    expect(second.queuedLightning).toHaveLength(2);
    expect(second.childModes).toEqual(["ref2va", "ref2va"]);
    expectLightning(second.queuedLightning[1]!, "reference_to_video", STEPS);
    expect(second.authorizedAcceleration).toEqual(first.authorizedAcceleration);
  });
}

// A different step count must reach the compiled canvas: a harness that echoed a number but left the
// scheduler on a fixed value would pass the rows above only at that value.
test("the authorized step count, not a constant, reaches the scheduler", async ({
  page,
}) => {
  await page.goto(
    "/frameSequence.html?task=i2va&crop=false&fast=lightning&steps=7",
  );
  await expect(page.locator("#status")).toHaveText("idle");
  await page
    .getByRole("button", { name: "Generate approved sequence" })
    .click();
  await expect(page.locator("#status")).toHaveText("active");
  const first = await frame(page);
  expect(first.authorizedAcceleration).toEqual({
    image_to_video: { mode: "lightning", steps: 7 },
  });
  expectLightning(first.queuedLightning[0]!, "image_to_video", 7);
});

// The authorization is a promise the child cannot quietly break. Each row removes one thing the child
// would need to keep it; the child is refused, nothing is queued, and the parent stops.
for (const [page_, query, family] of [
  ["frameSequence", "task=i2va&crop=false", "frame"],
  ["visualSequence", "set=image&crop=false", "visual"],
] as const) {
  for (const [label, template] of [
    ["a template without the Lightning switch", "plain"],
    ["a host without the Lightning LoRA", "no_turbo"],
  ] as const) {
    test(`${family} chain authorized as lightning refuses its child on ${label}, queuing nothing`, async ({
      page,
    }) => {
      await page.goto(
        `/${page_}.html?${query}&fast=lightning&steps=${STEPS}&template=${template}`,
      );
      await expect(page.locator("#status")).toHaveText("idle");
      await page
        .getByRole("button", { name: "Generate approved sequence" })
        .click();
      await expect(page.locator("#status")).toHaveText("failed");
      const stopped =
        family === "frame" ? await frame(page) : await visual(page);
      expect(stopped.lastFailure).toBe("fast_generation_child_mismatch");
      expect(stopped.queues).toBe(0);
      expect(stopped.queuedLightning).toEqual([]);
      expect(stopped.authorizedAcceleration).toEqual({
        [family === "frame" ? "image_to_video" : "reference_to_video"]: {
          mode: "lightning",
          steps: STEPS,
        },
      });
    });
  }
}
