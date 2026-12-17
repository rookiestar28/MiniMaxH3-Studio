/**
 * what the server sends, read by the codec the sidebar uses.
 *
 * The fixture is written by `tests/test_assisted_sidebar_wire.py` from the real Python dispatch, and
 * that test fails when the two differ. Do not edit a value here by hand: each side once wrote its own
 * schema ids, and the sidebar refused every answer while both sides' tests passed.
 */
import { describe, expect, it } from "vitest";

import { decodeAssistedSidebarResult } from "../src/contracts/assistedPromptProposalCodec";
import cases from "./fixtures/assisted_sidebar_wire_cases.json";

describe("the Assisted sidebar wire", () => {
  it("decodes the server's proposal", () => {
    const result = decodeAssistedSidebarResult(cases.proposal);
    expect(result.state).toBe("proposal");
    expect(result.outcomeId).toBe("prompt_model.ok");
    expect(result.proposal?.candidate_text).toBe(
      cases.proposal.proposal.candidate_text,
    );
  });

  it("decodes the context-limit failure with its numbers", () => {
    const result = decodeAssistedSidebarResult(cases.context_exceeded);
    const sent = cases.context_exceeded.execution.outcome.parameters;
    expect(result.state).toBe("failed");
    expect(result.outcomeId).toBe("prompt_model.context_exceeded");
    expect(result.proposal).toBeNull();
    expect(sent.ceiling_tokens).toBe(256);
    expect(sent.required_tokens).toBeGreaterThan(sent.ceiling_tokens);
    expect(result.contextShortfall).toEqual({
      requiredTokens: sent.required_tokens,
      ceilingTokens: sent.ceiling_tokens,
      reservedOutputTokens: sent.reserved_output_tokens,
    });
  });

  it("decodes a proposal whose repair was adopted", () => {
    expect(cases.repair_adopted.execution.draft.adoption.adopted).toBe(true);
    const result = decodeAssistedSidebarResult(cases.repair_adopted);
    expect(result.state).toBe("proposal");
    expect(result.outcomeId).toBe("prompt_model.ok");
    expect(result.proposal?.receipt.attempts).toBe(2);
  });
});
