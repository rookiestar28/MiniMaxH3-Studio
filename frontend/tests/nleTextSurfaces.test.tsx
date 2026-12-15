/**
 * The clip editor's text surfaces: the Sequence tab's rows as plates, the import status as a
 * notice, the hint step on the editor's explaining lines, the save state as a chip, and the rules
 * that draw them ( C1, C3).
 */
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { NleSequencePanel } from "../src/components/nle/NleSequencePanel";
import { NleWorkspace } from "../src/components/nle/NleWorkspace";
import { fill, nleCopy } from "../src/components/nle/nleCopy";
import { plainReason } from "../src/components/plainReasons";
import {
  ImportToEditor,
  type ProductionImportToEditor,
} from "../src/components/ProductionWorkbench";
import { decodeManagedSequenceProjection } from "../src/host/managedSequenceClient";
import { SUPPORTED_LOCALES } from "../src/i18n/catalog";
import { initialNleSequenceState } from "../src/state/nleWorkspaceState";
import { fp } from "./support/continuationFixtures";
import { sequenceProductionProjection } from "./support/nleSequenceFixture";
import { bindingFixture, expandedState } from "./support/nleWorkspaceBinding";

afterEach(cleanup);

const workspaceCss = readFileSync(
  join(process.cwd(), "src/components/nle/nleWorkspace.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the first rule whose selector list is exactly `selector`. */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(
    workspaceCss,
  );
  if (found === null) throw new Error(`no rule ${selector}`);
  return found[1]!;
}

function slotWire(ordinal: number, state: string) {
  return {
    schema: "h3.context.managed_sequence_slot.v1",
    segment_id: `segment.${ordinal}`,
    ordinal,
    state,
    attempt_epoch: 1,
    eligible_execution_fingerprint: fp(String(ordinal)),
    child_run_handle: null,
    child_state_fingerprint: null,
    graph_fingerprint: null,
    compiled_prompt_fingerprint: null,
    canvas_write_fingerprint: null,
    queue_prompt_id: null,
    artifact_receipt_fingerprint: null,
    terminal_fingerprint: null,
  };
}

const parentProjection = () =>
  decodeManagedSequenceProjection({
    schema: "h3.context.managed_sequence_projection.v1",
    parent_sequence_id: "managed.sequence.1",
    authorization_fingerprint: fp("1"),
    state: "succeeded",
    revision: 9,
    etag: fp("3"),
    lease: {
      schema: "h3.context.managed_sequence_lease.v1",
      created_at: "4059000000000000",
      idle_deadline: "409f400000000000",
      active_deadline: null,
      absolute_deadline: "40f51f4000000000",
      idle_expiry_handled: false,
    },
    active_segment_id: null,
    slots: [slotWire(1, "succeeded"), slotWire(2, "failed")],
  });

const sequenceBinding = (locale: (typeof SUPPORTED_LOCALES)[number]) =>
  bindingFixture({
    locale,
    production: {
      status: "ready",
      projection: sequenceProductionProjection("succeeded"),
    },
    state: expandedState({
      sequence: {
        ...initialNleSequenceState,
        projection: parentProjection(),
      },
    }),
  });

describe.each(SUPPORTED_LOCALES)("the Sequence tab's rows in %s", (locale) => {
  it("draws each run slot as a card with its state in a chip, in the same words", () => {
    const rendered = render(
      <NleSequencePanel binding={sequenceBinding(locale)} />,
    );
    const text = nleCopy(locale).sequence;
    const rows = [
      ...rendered.container.querySelectorAll<HTMLElement>(
        "li[data-h3-nle-segment]",
      ),
    ];
    expect(rows.map((row) => row.dataset.state)).toEqual([
      "succeeded",
      "failed",
    ]);
    for (const [index, [state, tone]] of [
      ["succeeded", "ok"],
      ["failed", "danger"],
    ].entries()) {
      const row = rows[index]!;
      expect(row.classList.contains("h3-seg-card")).toBe(true);
      const chip = row.querySelector<HTMLElement>(".h3-nle-chip")!;
      expect(chip.dataset.tone).toBe(tone);
      expect(chip.textContent).toBe(
        fill(text.slot, {
          ordinal: index + 1,
          state: plainReason(locale, "slot", state!),
        }),
      );
    }
    expect(
      rows[1]!.querySelector('[data-h3-nle-control="sequence.retry_segment"]'),
    ).not.toBeNull();
  });

  it("shows each segment's durations as a display box", () => {
    const rendered = render(
      <NleSequencePanel binding={sequenceBinding(locale)} />,
    );
    const list = rendered.container.querySelector(
      `ol[aria-label="${nleCopy(locale).sequence.segmentDurations}"]`,
    )!;
    const rows = [...list.children];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows)
      expect(row.classList.contains("h3-readout")).toBe(true);
  });
});

const importState = (
  overrides: Partial<ProductionImportToEditor["state"]>,
): ProductionImportToEditor["state"] => ({
  status: "idle",
  editorStatus: "unverified",
  refusal: null,
  receipt: null,
  ...overrides,
});

function importBinding(
  state: ProductionImportToEditor["state"],
): ProductionImportToEditor {
  return {
    state,
    selectionState: () => ({ eligible: true, reason: null, busy: false }),
    onImport: vi.fn(),
    onRetry: vi.fn(),
    onOpen: vi.fn(),
  };
}

describe("the editor's import status", () => {
  const projection = sequenceProductionProjection("succeeded");

  it("is one notice, with its tone by state, that stays the same live region", () => {
    const slot = document.body.appendChild(document.createElement("div"));
    const view = (state: ProductionImportToEditor["state"]) => (
      <ImportToEditor
        locale="en"
        projection={projection}
        busy={false}
        binding={importBinding(state)}
        variant="toolbar"
        noticeSlot={slot}
      />
    );
    const rendered = render(view(importState({ status: "importing" })));
    const status = () =>
      slot.querySelector<HTMLElement>('[data-h3-nle-status="import"]')!;
    const first = status();
    const seen: [string | undefined, string | undefined][] = [];
    for (const state of [
      importState({ status: "importing" }),
      importState({ status: "succeeded", receipt: { rows: [{}, {}, {}] } }),
      importState({
        status: "succeeded",
        editorStatus: "needs_action",
        receipt: { rows: [{}] },
      }),
      importState({ status: "uncertain" }),
      importState({ status: "refused", refusal: "service_unavailable" }),
    ]) {
      rendered.rerender(view(state));
      const node = status();
      expect(node).toBe(first);
      expect(node.classList.contains("h3-notice")).toBe(true);
      expect(node.getAttribute("role")).toBe("status");
      expect(node.getAttribute("aria-live")).toBe("polite");
      expect(node.querySelector(".h3-notice-mark")).not.toBeNull();
      seen.push([node.dataset.tone, node.dataset.code]);
    }
    expect(seen).toEqual([
      ["info", undefined],
      ["ok", undefined],
      ["warn", undefined],
      ["warn", undefined],
      ["danger", "service_unavailable"],
    ]);
    slot.remove();
  });
});

describe.each(SUPPORTED_LOCALES)("the workspace's lines in %s", (locale) => {
  it("puts every explaining line on the hint step and the save state in a chip", () => {
    const rendered = render(
      <NleWorkspace
        binding={bindingFixture({ locale })}
        onEdgeGestureActive={() => undefined}
      />,
    );
    const lines = [...rendered.container.querySelectorAll("p.h3-nle-note")];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines.filter(
      (line) => line.getAttribute("role") !== "status",
    ))
      expect(line.classList.contains("h3-hint"), line.textContent!).toBe(true);
    const save = rendered.container.querySelector(
      '[data-h3-nle-region="timeline"] p[role="status"]',
    )!;
    const chip = save.querySelector<HTMLElement>(".h3-nle-chip")!;
    expect(chip.textContent).toBe(save.textContent);
    expect(chip.dataset.tone).toBeDefined();
  });
});

describe("the rules that draw the editor's surfaces", () => {
  it("gives the transport timecode, a value read back, the display step", () => {
    const timecode = rule(".h3-nle-timecode");
    expect(timecode).toContain("color: var(--h3-text-body)");
    expect(timecode).toMatch(/font:\s*12\.5px\/1\s+"Cascadia Mono"/);
    expect(timecode).toContain("font-variant-numeric: tabular-nums");
    expect(
      rule('.h3-nle-timecode > [data-h3-nle-timecode-part="current"]'),
    ).toContain("color: var(--h3-accent-ink)");
  });

  it("draws a value field as a well you type into", () => {
    const well = rule(".h3-nle-value");
    expect(well).toContain("border: 1px solid var(--h3-line-strong)");
    expect(well).toContain("border-radius: var(--h3-radius-control)");
    expect(well).toContain("box-shadow: var(--h3-well-shadow)");
  });

  it("groups a section's field rows on one plate, a hairline between rows", () => {
    const plate = rule(".h3-nle-property-body");
    expect(plate).toContain("background: var(--h3-readout-fill)");
    expect(plate).toContain("border: 1px solid var(--h3-readout-edge)");
    expect(workspaceCss).toMatch(
      /\.h3-nle-property-body\s*>\s*\*\s*\+\s*:is\([^)]*\)::before\s*\{[^}]*border-top: 1px solid var\(--h3-readout-edge\)/,
    );
  });

  it("drops the slot's left state rule and the import's own plate, and keeps the plate aliases in tokens.css", () => {
    expect(workspaceCss).not.toMatch(/\.h3-nle-slots li\[data-state/);
    expect(workspaceCss).not.toContain(".h3-nle-bin-foot > .h3p-meta");
    expect(workspaceCss).not.toMatch(
      /--h3-(readout|notice|text-measure)[a-z-]*\s*:/,
    );
  });
});
