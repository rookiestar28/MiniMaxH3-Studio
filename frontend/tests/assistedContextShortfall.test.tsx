import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SidebarStages,
  initialSidebarStagesDraft,
} from "../src/components/SidebarStages";
import {
  decodeAssistedSidebarResult,
  type AssistedContextShortfall,
} from "../src/contracts/assistedPromptProposalCodec";
import { createAuthoringSession } from "../src/host/authoringSession";
import {
  providerCopy,
  stageChromeCatalog,
  stageLabelsCatalog,
  type Locale,
} from "../src/i18n/catalog";
import {
  createShellSession,
  type ShellRuntime,
} from "../src/lifecycle/shellSession";
import { validSidebarWorkspace } from "./sidebarWorkspaceFixture";

afterEach(cleanup);

/** The parameters the backend's budget refusal sends today. */
const budget = {
  estimated_input_tokens: 9_000,
  reserved_output_tokens: 1_024,
  required_tokens: 10_150,
  ceiling_tokens: 8_192,
  requested_step: 0,
};

function failed(
  parameters: Record<string, unknown>,
  outcomeId = "prompt_model.context_exceeded",
) {
  return decodeAssistedSidebarResult({
    schema: "h3.context.assisted_sidebar_result.v1",
    state: "failed",
    proposal: null,
    execution: {
      schema: "h3.context.assisted_draft.execution.v1",
      draft: null,
      receipt: null,
      outcome: {
        schema: "h3-context-prompt-model-provider/1",
        outcome_id: outcomeId,
        severity: "warning",
        remediation: "none",
        retryable: false,
        parameters,
        untrusted_provider_detail: null,
      },
    },
  });
}

describe("context refusal numbers", () => {
  it("keeps the three counts of a budget refusal", () => {
    expect(failed(budget).contextShortfall).toEqual({
      requiredTokens: 10_150,
      ceilingTokens: 8_192,
      reservedOutputTokens: 1_024,
    });
  });

  it.each([
    ["no parameters", {}],
    ["a missing count", { ...budget, required_tokens: undefined }],
    ["a negative count", { ...budget, ceiling_tokens: -1 }],
    ["a text value", { ...budget, required_tokens: "10150" }],
    ["a flag", { ...budget, reserved_output_tokens: true }],
    ["no shortfall", { ...budget, required_tokens: 8_192 }],
  ])("drops them for %s", (_name, parameters) => {
    const wire = JSON.parse(JSON.stringify(parameters)) as Record<
      string,
      unknown
    >;
    const result = failed(wire);
    expect(result.outcomeId).toBe("prompt_model.context_exceeded");
    expect(result.contextShortfall).toBeUndefined();
  });

  it("keeps none for another outcome", () => {
    expect(
      failed(budget, "prompt_model.request_too_large").contextShortfall,
    ).toBeUndefined();
  });
});

function alertFor(locale: Locale, shortfall?: AssistedContextShortfall) {
  render(
    <SidebarStages
      projection={validSidebarWorkspace}
      locale={locale}
      busy={false}
      assistedAuthorized
      onAction={vi.fn()}
      onClientFailure={vi.fn()}
      assistedFailure="prompt_model.context_exceeded"
      assistedShortfall={shortfall}
    />,
  );
  fireEvent.click(
    screen.getByRole("tab", { name: stageLabelsCatalog[locale].audit }),
  );
  return screen.getByRole("alert").textContent;
}

describe("context refusal copy", () => {
  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "states the shortfall, rounded up to 100, in %s",
    (locale) => {
      const text = stageChromeCatalog[locale];
      expect(alertFor(locale, failed(budget).contextShortfall)).toBe(
        text.assistedContextShortfall.replace("{count}", "2000"),
      );
      expect(text.assistedContextShortfall).toContain("{count}");
    },
  );

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "offers only a larger model when the reply reserve fills the context, in %s",
    (locale) => {
      const shortfall = {
        requiredTokens: 8_201,
        ceilingTokens: 2_048,
        reservedOutputTokens: 2_048,
      };
      expect(alertFor(locale, shortfall)).toBe(
        stageChromeCatalog[locale].assistedContextNeedsLargerModel.replace(
          "{count}",
          "6200",
        ),
      );
    },
  );

  it.each(["en", "zh-TW", "zh-CN"] as const)(
    "shows the catalog sentence without numbers in %s",
    (locale) => {
      expect(alertFor(locale)).toBe(
        providerCopy(locale).outcome.context_exceeded,
      );
    },
  );
});

describe("context refusal ownership", () => {
  it("replaces the numbers with each refusal", async () => {
    const session = createShellSession();
    session.workspaceState = {
      status: "ready",
      projection: validSidebarWorkspace,
    };
    session.workspaceDraft = initialSidebarStagesDraft(validSidebarWorkspace);
    const reply = (result: unknown) => ({
      kind: "assisted",
      result,
      proposal: null,
    });
    const sendAssisted = vi
      .fn()
      .mockResolvedValueOnce(reply(failed(budget)))
      .mockResolvedValueOnce(reply(failed({})));
    const controller = createAuthoringSession({
      session,
      deps: { actions: { sendAssisted } },
      actions: { renderCurrent: vi.fn() },
    } as unknown as ShellRuntime);
    const optimize = () =>
      controller.runWorkspaceAction({ action: "optimize_prompt", payload: {} });

    await optimize();
    expect(session.assistedFailure).toBe("prompt_model.context_exceeded");
    expect(session.assistedShortfall?.requiredTokens).toBe(10_150);

    await optimize();
    expect(session.assistedFailure).toBe("prompt_model.context_exceeded");
    expect(session.assistedShortfall).toBeUndefined();
  });
});
