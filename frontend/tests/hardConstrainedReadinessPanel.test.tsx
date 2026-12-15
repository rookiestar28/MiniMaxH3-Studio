// A plan whose segment keeps input from the H3 Hard Constraint Producer node holds sequence
// readiness under its own reason. The panel shows that reason's plain sentence and keeps the code
// on the element for diagnostics, as it does for every other readiness reason.

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { plainReason } from "../src/components/plainReasons";
import { decodeManagedReadiness } from "../src/contracts/managedQualificationCodec";
import type { Locale } from "../src/i18n/catalog";
import {
  initialNlePlanningState,
  initialNleReadinessState,
} from "../src/state/nleWorkspaceState";
import {
  fp,
  planningProjection,
  productionProjection,
  readyReadiness,
} from "./support/nleSequenceFixture";
import { bindingFixture, expandedState } from "./support/nleWorkspaceBinding";
import { ProductionAndEditorSequence } from "./support/nleSequenceComposition";

afterEach(cleanup);

const CODE = "qualification_segment_hard_constrained";
const LOCALES: readonly Locale[] = ["en", "zh-TW", "zh-CN"];
const MACHINE_TOKEN = /\b[a-z][a-z0-9]*_[a-z0-9_]+\b/u;
const INTERNAL_VOCABULARY =
  /qualif|receipt|authorit|fingerprint|projection|process-local|資格|收據|权限收据|投影/iu;

function pane(locale: Locale, reason: string) {
  const projection = planningProjection({
    admission_id: "admission_owned",
    proposal: {
      proposal_id: "proposal_owned",
      revision: 1,
      fingerprint: fp("6"),
      importable: false,
      blocker_codes: [],
      start_hold_codes: ["managed_execution_qualification_pending"],
      segments: [1, 2].map((ordinal) => ({
        segment_id: `segment_${ordinal}`,
        ordinal,
        task_mode: "t2va",
        duration_seconds: 10,
        join_policy: "cut",
        local_prompt: "A blue sphere turns.",
      })),
    },
  });
  const binding = bindingFixture({
    locale,
    production: {
      status: "ready",
      projection: productionProjection(fp("a")),
    },
    contextAvailable: true,
    state: expandedState({
      planning: {
        ...initialNlePlanningState,
        status: "imported",
        projection,
        boundWorkspaceFingerprint: fp("a"),
      },
      readiness: {
        ...initialNleReadinessState,
        status: "held",
        readiness: decodeManagedReadiness({
          ...readyReadiness(),
          status: "held",
          reason,
          qualification_fingerprint: null,
          qualification: null,
        }),
        boundPlanFingerprint: fp("b"),
      },
    }),
  } as Parameters<typeof bindingFixture>[0]);
  return render(<ProductionAndEditorSequence binding={binding} />);
}

describe("hard-constrained segment readiness panel", () => {
  it.each(LOCALES)(
    "shows the plain sentence and keeps the code on the element in %s",
    (locale) => {
      const view = pane(locale, CODE);
      const element = view.container.querySelector(
        '[data-h3-nle-status="readiness-reason"]',
      );
      expect(element).not.toBeNull();
      expect(element!.getAttribute("data-code")).toBe(CODE);
      const text = element!.textContent ?? "";
      expect(text).toBe(plainReason(locale, "readiness", CODE));
      expect(text).toContain("H3 Hard Constraint Producer");
      expect(text).not.toMatch(MACHINE_TOKEN);
      expect(text).not.toMatch(INTERNAL_VOCABULARY);
    },
  );

  it.each(LOCALES)(
    "keeps the host-bindings reason on its own sentence in %s",
    (locale) => {
      const view = pane(locale, "qualification_host_bindings_unavailable");
      const element = view.container.querySelector(
        '[data-h3-nle-status="readiness-reason"]',
      );
      expect(element!.getAttribute("data-code")).toBe(
        "qualification_host_bindings_unavailable",
      );
      expect(element!.textContent).not.toContain("H3 Hard Constraint Producer");
    },
  );
});
