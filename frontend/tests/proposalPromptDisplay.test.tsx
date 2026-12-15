/**
 * The proposed-plan list shows each segment's prompt as labelled blocks. The text is the backend's
 * canonical H3 prompt, `heading: body` blocks separated by a blank line; only its layout changes
 * here, never the text that is stored or sent.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { NlePlanningSection } from "../src/components/nle/NlePlanningSection";
import { nleCopy } from "../src/components/nle/nleCopy";
import type { NleWorkspaceBinding } from "../src/components/nle/nleWorkspaceBinding";
import type { PlanningProjection } from "../src/contracts/productionPlanningCodec";
import { SUPPORTED_LOCALES, type Locale } from "../src/i18n/catalog";
import {
  initialNlePlanningState,
  initialNleReadinessState,
} from "../src/state/nleWorkspaceState";
import { fp, planningProjection } from "./support/nleSequenceFixture";

afterEach(cleanup);

const RAW_HEADING =
  /(?:subject_definitions|summary|retention_analysis|integrated_multimodal_description|detailed_description|overall_soundscape|non_diegetic_music):/;

function projectionWith(localPrompt: string): PlanningProjection {
  return planningProjection({
    admission_id: "admission_owned",
    proposal: {
      proposal_id: "proposal_owned",
      revision: 1,
      fingerprint: fp("6"),
      importable: true,
      blocker_codes: [],
      start_hold_codes: [],
      segments: [
        {
          segment_id: "segment_1",
          ordinal: 1,
          task_mode: "t2va",
          duration_seconds: 10,
          join_policy: "cut",
          local_prompt: localPrompt,
        },
      ],
    },
  }) as unknown as PlanningProjection;
}

function show(projection: PlanningProjection, locale: Locale = "en") {
  const { container } = render(
    <NlePlanningSection
      locale={locale}
      planning={{
        ...initialNlePlanningState,
        status: "proposed",
        projection,
        boundWorkspaceFingerprint: fp("a"),
      }}
      readiness={initialNleReadinessState}
      workspaceFingerprint={fp("a")}
      enabled
      actions={
        new Proxy(
          {},
          { get: () => () => undefined },
        ) as NleWorkspaceBinding["actions"]
      }
    />,
  );
  return container.querySelector<HTMLElement>(
    '[data-h3-nle-segment="segment_1"]',
  )!;
}

/** The prompt's blocks as shown: which field each is, its label and its body. */
function blocks(item: HTMLElement) {
  return [
    ...item.querySelectorAll<HTMLElement>("[data-h3-nle-prompt-block]"),
  ].map((block) => ({
    field: block.dataset["h3NlePromptBlock"],
    label: block.querySelector("strong")?.textContent ?? null,
    body: block.querySelector("small")?.textContent ?? null,
  }));
}

const canonical = (...sections: string[]) => sections.join("\n\n");

describe("the prompt in the proposed-plan list", () => {
  it.each(SUPPORTED_LOCALES)(
    "shows each block under its label, with no raw field name (%s)",
    (locale) => {
      const copy = nleCopy(locale).sequence;
      const item = show(
        projectionWith(
          canonical(
            "subject_definitions: A red fox.",
            "summary: A fox crosses a field.",
            "retention_analysis: The fox is kept.",
            "integrated_multimodal_description: [Shot 1] The fox runs.",
            "detailed_description: [Shot 1] Grass bends.",
            "overall_soundscape: Wind.",
            "non_diegetic_music: A slow cello.",
          ),
        ),
        locale,
      );
      const fields = copy.promptFields;
      expect(blocks(item)).toEqual([
        {
          field: "subject_definitions",
          label: fields.subject_definitions,
          body: "A red fox.",
        },
        {
          field: "summary",
          label: fields.summary,
          body: "A fox crosses a field.",
        },
        {
          field: "retention_analysis",
          label: fields.retention_analysis,
          body: "The fox is kept.",
        },
        {
          field: "integrated_multimodal_description",
          label: fields.integrated_multimodal_description,
          body: "[Shot 1] The fox runs.",
        },
        {
          field: "detailed_description",
          label: fields.detailed_description,
          body: "[Shot 1] Grass bends.",
        },
        {
          field: "overall_soundscape",
          label: fields.overall_soundscape,
          body: "Wind.",
        },
        {
          field: "non_diegetic_music",
          label: fields.non_diegetic_music,
          body: "A slow cello.",
        },
      ]);
      for (const label of Object.values(fields))
        expect(label.length).toBeGreaterThan(0);
      expect(item.textContent).not.toMatch(RAW_HEADING);
    },
  );

  it("omits only the blocks that say nothing", () => {
    const item = show(
      projectionWith(
        canonical(
          "subject_definitions: No reusable subject was declared.",
          "integrated_multimodal_description: [Shot 1] The fox runs.",
          "overall_soundscape: Not specified.",
          "non_diegetic_music: N/A",
        ),
      ),
    );
    expect(blocks(item).map((block) => block.field)).toEqual([
      "integrated_multimodal_description",
    ]);
  });

  it.each(SUPPORTED_LOCALES)(
    "says Silent for a soundscape of N/A, which asks for a silent video (%s)",
    (locale) => {
      const copy = nleCopy(locale).sequence;
      const item = show(
        projectionWith(
          canonical(
            "integrated_multimodal_description: [Shot 1] The fox runs.",
            "overall_soundscape: N/A",
            "non_diegetic_music: N/A",
          ),
        ),
        locale,
      );
      expect(blocks(item).slice(1)).toEqual([
        {
          field: "overall_soundscape",
          label: copy.promptFields.overall_soundscape,
          body: copy.promptSilent,
        },
      ]);
    },
  );

  it("shows a leading alignment paragraph without a label and formats what follows", () => {
    const lead = "For <Picture 1> as the first frame, keep its composition.";
    const item = show(
      projectionWith(
        canonical(
          lead,
          "integrated_multimodal_description: [Shot 1] The fox runs.",
          "overall_soundscape: Wind.",
        ),
      ),
    );
    expect(blocks(item)).toEqual([
      { field: "lead", label: null, body: lead },
      expect.objectContaining({ field: "integrated_multimodal_description" }),
      expect.objectContaining({ field: "overall_soundscape", body: "Wind." }),
    ]);
  });

  it("keeps line breaks and blank lines inside a body", () => {
    const body = "Line one.\nLine two.\n\nA second paragraph: still the same.";
    const item = show(
      projectionWith(
        canonical(`retention_analysis: ${body}`, "overall_soundscape: Wind."),
      ),
    );
    expect(blocks(item)[0]).toMatchObject({
      field: "retention_analysis",
      body,
    });
    expect(blocks(item)).toHaveLength(2);
  });

  it("leaves a field name inside a body alone", () => {
    const body = "[Shot 1] A sign reads overall_soundscape: loud.";
    const item = show(
      projectionWith(`integrated_multimodal_description: ${body}`),
    );
    expect(blocks(item)).toEqual([
      expect.objectContaining({
        field: "integrated_multimodal_description",
        body,
      }),
    ]);
  });

  it("shows a text with no known field verbatim", () => {
    const text = "global_subject_ids: fox\n[Shot 1] The fox runs.";
    const item = show(projectionWith(text));
    expect(blocks(item)).toEqual([]);
    expect(item.textContent).toContain(text);
  });

  it("changes nothing in the proposal it shows", () => {
    const projection = projectionWith(
      canonical(
        "integrated_multimodal_description: [Shot 1] The fox runs.",
        "overall_soundscape: Not specified.",
        "non_diegetic_music: N/A",
      ),
    );
    const before = structuredClone(projection);
    show(projection);
    expect(projection).toEqual(before);
  });
});
