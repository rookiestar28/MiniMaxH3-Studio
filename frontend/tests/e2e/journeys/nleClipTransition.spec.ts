// the whole action in a browser with a stubbed host, with one try and with two.
import { expect, test } from "@playwright/test";

import { clipTransitionCopy } from "../../../src/components/nle/clipTransitionCopy";

type Log = { sent: string[]; queued: string[]; intents: string[] };

const copy = clipTransitionCopy.en;

for (const { tries, name, sentence } of [
  { tries: 1, name: "one try", sentence: copy.states.placed },
  { tries: 2, name: "two tries", sentence: copy.states.placedWeak },
]) {
  test(`generates and places a transition in ${name}`, async ({ page }) => {
    await page.goto(`/nleClipTransition.html?tries=${tries}`);
    const generate = page.locator(
      '[data-h3-nle-control="transition.generate"]',
    );
    const run = page.locator('[data-h3-nle-status="clip-transition-run"]');

    await expect(
      page.locator('[data-h3-nle-status="clip-transition-notes"] li').first(),
    ).toHaveText(copy.notes.length);
    await expect(generate).toBeDisabled();
    await page
      .locator('[data-h3-nle-control="transition.firstShows"]')
      .fill("a lighthouse on a cliff");
    await page
      .locator('[data-h3-nle-control="transition.secondShows"]')
      .fill("a forest path in fog");
    await expect(generate).toBeEnabled();
    await generate.click();

    await expect(run).toHaveAttribute("data-code", "placed");
    await expect(run).toHaveText(sentence);
    // The same cut can be offered again: the session asked for it anew.
    await expect(generate).toBeEnabled();

    const log = await page.evaluate(
      () => (window as unknown as { transitionHarness: Log }).transitionHarness,
    );
    expect(log.sent.filter((action) => action !== "check")).toEqual(
      tries === 1 ? ["begin", "complete"] : ["begin", "complete", "complete"],
    );
    expect(log.queued).toHaveLength(tries);
    expect(log.queued[0]!.split(",")).toEqual(
      expect.arrayContaining(["tail_left", "tail_right", "finish", "save"]),
    );
    expect(log.intents).toEqual(["read_projection", "read_timeline_history"]);
  });
}
