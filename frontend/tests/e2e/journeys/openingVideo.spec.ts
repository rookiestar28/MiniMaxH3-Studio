import { test, expect, type Page } from "@playwright/test";

import type {} from "../../../e2e/nleSequence";

// A longer video that starts from the end of one the user has, through the real planning section,
// sequence tab, NLE session and serial runner; only the host answers are scripted. The server side
// of each step is covered by the Python tests. Assertions measure no time: every wait is on a state.

const VIDEO_FILE = "clips/mine.mp4";

const control = (page: Page, id: string) =>
  page.locator(`[data-h3-nle-control="${id}"]`);
const status = (page: Page, name: string) =>
  page.locator(`[data-h3-nle-status="${name}"]`);
const snapshot = (page: Page) =>
  page.evaluate(() => window.nleSequenceHarness.snapshot());

async function chooseVideo(
  page: Page,
  variant: "mine" | "short",
  locale: "en" | "zh-TW" | "zh-CN" = "en",
) {
  await page.goto(`/nleSequence.html?video=${variant}&locale=${locale}`);
  await control(page, "planning.target_seconds").fill("20");
  await control(page, "planning.opening_video").selectOption("12");
  await control(page, "planning.prepare_context").click();
}

test("a film continues the chosen video through Start and a retry of segment 1", async ({
  page,
}) => {
  await chooseVideo(page, "mine");

  await test.step("the facts of the video are shown and no reference picture is offered", async () => {
    const facts = status(page, "planning-opening-video-facts");
    await expect(facts).toContainText("1280 × 720");
    await expect(facts).toContainText("with sound");
    await expect(status(page, "planning-opening-video-crop")).toBeVisible();
    await expect(control(page, "planning.reference_picture")).toHaveCount(0);
  });

  await test.step("the proposal marks segment 1 as continuing the video", async () => {
    await control(page, "planning.admit_canonical").click();
    await control(page, "planning.propose").click();
    await expect(status(page, "planning-opening-segment")).toContainText(
      "Continues your video",
    );
    await expect(status(page, "planning-opening-segment")).toHaveCount(1);
    await control(page, "planning.approve_import").click();
  });

  await test.step("Start names the video again with a receipt of its own", async () => {
    await expect(status(page, "plan").first()).toContainText("Plan imported");
    await page
      .locator(
        '[data-h3-nle-region="sequence"] [data-h3-nle-control="readiness.request"]',
      )
      .click();
    await expect(
      page.locator(
        '[data-h3-nle-region="sequence"] [data-h3-nle-status="readiness"]',
      ),
    ).toHaveAttribute("data-state", "ready");
    await control(page, "sequence.start").click();
    await control(page, "sequence.replace_confirm").click();
    await expect
      .poll(async () => (await snapshot(page)).engine.queueCalls)
      .toBe(1);
    const started = await snapshot(page);
    const [prepared] = started.videoRequests;
    expect(started.videoRequests).toHaveLength(1);
    expect(prepared).toMatchObject({
      by: "prepare_context",
      locator: VIDEO_FILE,
    });
    const authorized = started.engine.openingSource as {
      locator: string;
      source_identity: { receipt_handle: string };
    };
    expect(authorized.locator).toBe(VIDEO_FILE);
    expect(authorized.source_identity.receipt_handle).not.toBe(
      prepared!.receipt,
    );
    // The reload pointer keeps which video, as a fingerprint and never as a name.
    expect(started.pointer?.openingSourceFingerprint).toMatch(
      /^sha256:[0-9a-f]{64}$/,
    );
    expect(JSON.stringify(started.pointer)).not.toContain("mine");
  });

  await test.step("a failed segment 1 is retried without naming the video again", async () => {
    await page.evaluate(() => window.nleSequenceHarness.failCurrent());
    const readsBefore = (await snapshot(page)).events.filter(
      (event) => event === "video:identity",
    ).length;
    await control(page, "sequence.retry_segment").click();
    await expect
      .poll(async () => (await snapshot(page)).engine.queueCalls)
      .toBe(2);
    const retried = await snapshot(page);
    expect(retried.events).toContain("sequence:retry");
    expect(
      retried.events.filter((event) => event === "video:identity"),
    ).toHaveLength(readsBefore);
  });

  await test.step("the finished run says that the film holds the new part only", async () => {
    await page.evaluate(() => window.nleSequenceHarness.completeCurrent());
    await expect
      .poll(async () => (await snapshot(page)).engine.queueCalls)
      .toBe(3);
    await page.evaluate(() => window.nleSequenceHarness.completeCurrent());
    await expect(status(page, "sequence-opening-video")).toContainText(
      "Your own video is not in it.",
    );
  });
});

test("a video the server refuses at planning is named in a sentence", async ({
  page,
}) => {
  await chooseVideo(page, "short");

  const error = status(page, "planning-error");
  await expect(error).toHaveAttribute("data-code", "opening_source_too_short");
  await expect(error).toContainText(
    "The video is shorter than 1.7 seconds. Choose a longer one.",
  );
  await expect(control(page, "planning.admit_canonical")).toBeDisabled();
  expect((await snapshot(page)).engine.queueCalls).toBe(0);
});

// A `<small>` with no size of its own is drawn at the browser's "smaller". The sheet's floor test
// reads declared sizes and cannot see that, so these read the size the browser computed, for every
// element of the plan list that holds text of its own.
for (const { locale, floor, cardTitle } of [
  { locale: "en", floor: 11, cardTitle: 11 },
  { locale: "zh-TW", floor: 12, cardTitle: 13 },
  { locale: "zh-CN", floor: 12, cardTitle: 13 },
] as const)
  test(`no text of the plan list is under ${floor}px in ${locale}`, async ({
    page,
  }) => {
    await chooseVideo(page, "mine", locale);
    await control(page, "planning.admit_canonical").click();
    await control(page, "planning.propose").click();
    await expect(status(page, "planning-opening-segment")).toHaveCount(1);

    const texts = await page.locator(".h3-seg-list *").evaluateAll((nodes) =>
      nodes
        .filter(
          (node) =>
            node.getClientRects().length > 0 &&
            [...node.childNodes].some(
              (child) =>
                child.nodeType === Node.TEXT_NODE &&
                child.textContent!.trim() !== "",
            ),
        )
        .map((node) => ({
          tag: node.tagName,
          text: node.textContent!.trim().slice(0, 40),
          size: Number.parseFloat(getComputedStyle(node).fontSize),
        })),
    );
    // An empty reading would pass the floor and prove nothing.
    expect(texts.map((entry) => entry.tag)).toContain("SMALL");
    expect(texts.filter((entry) => entry.size < floor)).toEqual([]);
    await expect(
      status(page, "planning-opening-segment").locator("small"),
    ).toHaveCSS("font-size", `${cardTitle}px`);
  });
