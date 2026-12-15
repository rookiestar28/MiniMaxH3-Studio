import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const css = readFileSync(join(process.cwd(), "src/styles/tokens.css"), "utf8");
//  split the product shell; each guard reads the module that owns the
// behaviour it pins.
const registration = readFileSync(
  join(process.cwd(), "src/lifecycle/extensionRegistration.tsx"),
  "utf8",
);
const appModeSession = readFileSync(
  join(process.cwd(), "src/lifecycle/appModeSession.ts"),
  "utf8",
);
const correlation = readFileSync(
  join(process.cwd(), "src/lifecycle/appModeCorrelation.ts"),
  "utf8",
);
const metadata = readFileSync(
  join(process.cwd(), "src/components/H3Sidebar.tsx"),
  "utf8",
);
const stages = readFileSync(
  join(process.cwd(), "src/components/SidebarStages.tsx"),
  "utf8",
);
const buildMetadata = readFileSync(
  join(process.cwd(), "src/buildMetadata.ts"),
  "utf8",
);
const widthController = readFileSync(
  join(process.cwd(), "src/host/sidebarWidth.ts"),
  "utf8",
);
const supportedHostShell = [
  "candidate",
  "environment",
  "layout",
  "managed",
  "assets",
  "execution",
  "network",
]
  .map((name) =>
    readFileSync(join(process.cwd(), `tests/e2e/host/${name}.ts`), "utf8"),
  )
  .concat(
    [
      "registrationLifecycle",
      "contextSetup",
      "guideReadiness",
      "sourceRoles",
      "ref2vaBindings",
      "coinstallation",
      "materialization",
      "minimalAdmission",
      "managedArtifacts",
      "connectedMedia",
      "frameAuthority",
      "runtimeFailure",
      "weightSample",
      "closeout",
      "soundtrack",
      "optionalAuthoring",
    ].map((name) =>
      readFileSync(
        join(process.cwd(), `tests/e2e/journeys/host/${name}.spec.ts`),
        "utf8",
      ),
    ),
  )
  .join("\n");

describe("H3 sidebar presentation static boundaries", () => {
  it("keeps local stage tokens, narrow containment, and reduced-motion behavior", () => {
    for (const token of [
      "--h3-stage-intent",
      "--h3-stage-media",
      "--h3-stage-understand",
      "--h3-stage-audit",
      "--h3-stage-execute",
      "prefers-reduced-motion: reduce",
      "max-width: 320px",
    ]) {
      expect(css).toContain(token);
    }
    //  (plan 7.2; 4.7 row 33): the GitHub link is a raised control on the shared face,
    // its text in the raised accent ink, so it no longer draws the two white washes
    // (4 % at rest, 8 % on hover) this list used to keep.
    const github = css.match(/\.h3-context-github\s*\{([^}]*)\}/)?.[1];
    expect(github).toMatch(
      /background-image:\s*linear-gradient\(\s*180deg,\s*var\(--h3-face-top\),\s*var\(--h3-face-bottom\)\s*\)/,
    );
    expect(github).toContain("color: var(--h3-accent-ink-raised)");
  });

  it("uses the mounted sidebar inline size instead of viewport breakpoints", () => {
    expect(css).toMatch(
      /\.h3c\s*\{[\s\S]*container-type:\s*inline-size;[\s\S]*container-name:\s*h3-sidebar;/,
    );
    expect(css).toContain("@container h3-sidebar");
    expect(css).not.toMatch(
      /@media\s*\([^)]*(?:max|min)-width:\s*(?:480|481|640)px\)[\s\S]*\.h3-(?:app-mode|stage)/,
    );
  });

  it("scopes full block-size ownership to the extension mount", () => {
    expect(css).toMatch(
      /\[data-h3-context-mount\]\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*min-block-size:\s*100%;/,
    );
    expect(css).toMatch(
      /\[data-h3-context-mount\]\s*>\s*\.h3c\s*\{[^}]*flex:\s*1 0 auto;[^}]*min-block-size:\s*100%;/,
    );
    expect(css).not.toMatch(/\.sidebar-content-container\s*\{/);
  });

  //  C8 (owner approval of the boards, D4): the five stage keys give the first, longest
  // name the widest column, and a name that does not fit breaks only at its slash. (board
  // 03): the App Mode tabs are those same keys, with the number in the badge.
  it("keeps the stage keys in one row of five, the App Mode tabs included, breaking only at the slash", () => {
    expect(css).toMatch(
      /\.h3-stage-tabs\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1\.4fr\)\s+repeat\(4,\s*minmax\(0,\s*1fr\)\);/,
    );
    expect(metadata).toContain('className="h3-stage-tabs h3-app-mode-tabs"');
    expect(metadata).toContain(
      "className={`h3-stage-tab h3-stage-tab--${stage}`}",
    );
    expect(css).not.toMatch(/\.h3-app-mode-tabs\s*\{/);
    expect(css).not.toMatch(/\.h3-app-mode-tabs button/);
    expect(css).not.toMatch(
      /@container[^{}]*\{[\s\S]*?\.(?:h3-stage-tabs|h3-app-mode-tabs)\s*\{[^}]*grid-template-columns:/,
    );
    expect(css).not.toMatch(/\.h3-stage-tab\s*\{[^}]*white-space:\s*nowrap;/);
    expect(css).toMatch(/\.h3-stage-tab-part\s*\{[^}]*white-space:\s*nowrap;/);
    expect(stages).toMatch(/className="h3-stage-tab-part"/);
    expect(css).toMatch(/\.h3c \.h3-stage-tab\s*\{[^}]*min-height:\s*44px;/);
    // At 480 px the five equal columns cannot hold the longest first part, so there alone a part
    // may wrap inside itself; nowhere else.
    const narrow = css.match(
      /@container h3-sidebar \(max-width: 480px\) \{([\s\S]*?)\n\}/,
    )?.[1];
    expect(narrow).toMatch(
      /\.h3-app-mode-tabs \.h3-stage-tab-part\s*\{[^}]*white-space:\s*normal;/,
    );
    expect(
      css.match(/\.h3-app-mode-tabs \.h3-stage-tab-part\s*\{/g),
    ).toHaveLength(1);
    expect(stages).toMatch(/export function StageName\(/);
    expect(metadata).toContain("<StageName name={text.stages[index]} />");
  });

  //  (REPLY-1755): the page-switch track holds as many keys as the registry has. Fixed
  // three columns left two empty ones beside a lone Context key (run 3, the assisted harness).
  //  (plan 7.3, boards 05 and 06): the function tabs are compact underline tabs from the
  // row's left edge, on the page panel, with their 44 px targets.
  //  (plan 7.4 and 5.3, REPLY-1761, board 07): each Settings section is a card on the group
  // surface with the card radius, scoped to the page's own sections (the Production workbench keeps
  // its media tools without one), and bordered in forced colours.
  //  (plan 7.4; QUESTION-I539 F4, REPLY-1770): a settings row's control column has a fixed
  // maximum, so every row's control column is the same width and a group's controls align.
  //  (QUESTION-I539 F3): the GitHub link's themed face never fades, or a theme switch shows
  // its ink on a mid-grey face; only its border eases, like the shared raised controls.
  it("never fades the GitHub link's face", () => {
    const link = css.match(/^\.h3-context-github\s*\{([^}]*)\}/m)?.[1];
    expect(link).toMatch(/transition:\s*border-color var\(--st\) ease;/);
    expect(link).not.toMatch(/transition:[^;]*background/);
  });

  it("gives every settings row the same control column", () => {
    const row = css.match(/^\.h3s-r\s*\{([^}]*)\}/m)?.[1];
    expect(row).toMatch(
      /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+minmax\(10rem,\s*16rem\);/,
    );
  });

  it("draws each Settings section as a card on the group surface", () => {
    const card = css.match(
      /\.h3c \.h3s-p > :is\(\.h3s-mt, \.h3s-recovery, \.h3s-pv\) \{([^}]*)\}/,
    )?.[1];
    expect(card).toMatch(/border-radius:\s*var\(--h3-radius-panel\);/);
    expect(card).toMatch(/background:\s*var\(--h3-surface-1\);/);
    expect(css).toMatch(/--h3-radius-panel:\s*12px;/);
    expect(
      css.match(
        /\.h3c \.h3s-p > :is\(\.h3s-mt, \.h3s-recovery, \.h3s-pv\) \{/g,
      ),
    ).toHaveLength(2);
    expect(css).toMatch(
      /@media \(forced-colors: active\) \{[^@]*\.h3c \.h3s-p > :is\(\.h3s-mt, \.h3s-recovery, \.h3s-pv\) \{\s*border: 1px solid CanvasText;/,
    );
  });

  it("draws the function tabs as compact underline tabs on the page ground plate", () => {
    const row = css.match(/^\.h3-director-tabs\s*\{([^}]*)\}/m)?.[1];
    expect(row).toMatch(/display:\s*flex;/);
    expect(row).toMatch(/background:\s*var\(--h3-panel-0\);/);
    expect(row).not.toMatch(/grid-template-columns/);
    const tab = css.match(/^\.h3-director-tabs button\s*\{([^}]*)\}/m)?.[1];
    expect(tab).toMatch(/flex:\s*0 0 auto;/);
    expect(tab).toMatch(/min-width:\s*44px;/);
    expect(tab).toMatch(/min-height:\s*44px;/);
  });

  it("sizes the page-switch track by its registered keys, not by a fixed three", () => {
    const track = css.match(/^\.h3n\s*\{([^}]*)\}/m)?.[1];
    expect(track).toBeDefined();
    expect(track).toMatch(/grid-auto-flow:\s*column;/);
    expect(track).toMatch(/grid-auto-columns:\s*minmax\(72px,\s*1fr\);/);
    expect(track).not.toMatch(/grid-template-columns/);
  });

  //  (board 03; OWNER-356 replaces 's two lines): one bar, one row, in the order
  // name, version, page switch, GitHub link.
  it("puts the page switch in the title bar, between the version and the GitHub link", () => {
    const header = metadata.match(
      /<header className="h3-context-header">([\s\S]*?)<\/header>/,
    )?.[1];
    expect(header).toBeDefined();
    const heading = header!.indexOf('className="h3-context-heading"');
    const meta = header!.indexOf('className="h3-context-metadata"');
    const nav = header!.indexOf('<nav className="h3n"');
    const github = header!.indexOf('className="h3-context-github"');
    expect(heading).toBeGreaterThan(-1);
    expect(meta).toBeGreaterThan(heading);
    expect(nav).toBeGreaterThan(meta);
    expect(github).toBeGreaterThan(nav);
    expect(css).not.toMatch(
      /\.h3-context-metadata\s*\{[^}]*flex-basis:\s*100%;/,
    );
    expect(css).toMatch(/\.h3-context-metadata\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(css).toMatch(
      /\.h3-context-header > \.h3n\s*\{\s*margin-inline-start:\s*auto;/,
    );
  });

  it("pins the header and owns one semantic Task boundary", () => {
    expect(metadata).toContain('className="h3-context-state-dot"');
    expect(metadata).not.toContain('className="h3-context-kicker"');
    const header = css.match(/\.h3-context-header\s*\{([^}]*)\}/)?.[1];
    expect(header).toContain("display: flex");
    //  (board 03): the glass capsule holds one row of 48 px.
    expect(header).toContain("padding: 0 8px 0 14px");
    //  (changed assertion C11): no divider line; the capsule's edge is the glass edge and
    // shadow, so content fades under the bar.
    expect(header).not.toMatch(/(^|[;{\s])border(-bottom)?\s*:/);
    expect(header).toContain(
      "box-shadow: var(--h3-glass-edge), var(--h3-glass-shadow)",
    );
    const title = css.match(/\.h3-context-header h2\s*\{([^}]*)\}/)?.[1];
    expect(title).toContain("font: var(--h3-t-title)");
    expect(title).not.toMatch(/Arial/);
    expect(css).toMatch(
      /\.h3-context-state-dot\s*\{[^}]*width:\s*8px;[^}]*height:\s*8px;[^}]*border-radius:\s*50%;/,
    );
    const task = css.match(/\.h3-app-mode-form\s*\{([^}]*)\}/)?.[1];
    //  (boards 02 to 08, changed assertion): the Task card is lifted by the card shadow on
    // the base plate and draws no border; forced colours, which drop shadows, draw one back.
    expect(task).toMatch(/box-shadow:\s*var\(--h3-card-shadow\)/);
    expect(task).not.toMatch(/\bborder:\s*1px solid/);
    expect(css).toMatch(
      /@media \(forced-colors: active\) \{\s*\.h3c \.h3-status-card,\s*\.h3c \.h3-app-mode-form,[^{}]*\{\s*border:\s*1px solid CanvasText/,
    );
    for (const selector of [
      ".h3-app-stage-panel",
      ".h3sp",
      ".h3-app-stage-card",
    ]) {
      const body = css.match(
        new RegExp(`${selector.replaceAll(".", "\\.")}\\s*\\{([^}]*)\\}`),
      )?.[1];
      expect(body).toBeDefined();
      expect(body).not.toMatch(/\bborder:\s*1px solid/);
    }
  });

  it("uses a unified Task control family and accessibility fallbacks", () => {
    for (const token of [
      "--h3-section-border",
      "--h3-control-border",
      "--h3-divider",
    ])
      expect(css).toContain(token);
    expect(css).toMatch(
      /--h3-section-border:\s*color-mix\(\s*in srgb,\s*var\(--h3-text\) 46%,\s*var\(--h3-surface\)\s*\)/,
    );
    expect(css).toMatch(
      /\.h3-app-mode-form :is\(select, input, textarea\)\s*\{[^}]*border:\s*1px solid var\(--h3-control-border\)/,
    );
    expect(css).toMatch(
      /@media \(forced-colors: active\)[\s\S]*\.h3-app-mode-form[\s\S]*border-color:\s*ButtonText/,
    );
    for (const stage of ["intent", "media", "understand", "audit", "execute"])
      expect(css).toContain(`--h3-stage-${stage}`);
  });

  it("keeps width ownership behind the lifecycle and the link literal", () => {
    expect(registration).toContain(
      "createSidebarWidthController(nextContainer)",
    );
    expect(metadata).toContain('target="_blank"');
    expect(metadata).toContain('rel="noopener noreferrer"');
    expect(buildMetadata).toContain(
      "https://github.com/rookiestar28/ComfyUI-MiniMaxH3-Studio",
    );
    expect(css).not.toMatch(
      /(?:magicui|aceternity|shadcn|react[- ]bits|tailwind|radix)/i,
    );
  });

  it("keeps width qualification local and reversible without persistence or transport", () => {
    expect(widthController).toContain("mount.closest");
    expect(widthController).toContain("observer?.disconnect");
    expect(widthController).not.toMatch(
      /(?:localStorage|sessionStorage|indexedDB|fetch\s*\(|XMLHttpRequest|navigator\.sendBeacon)/,
    );
    expect(widthController).not.toMatch(
      /(?:comfyAPI|extensionManager|private|window\.__|globalThis\.__)/i,
    );
  });

  it("qualifies only direct same-topology splitter owners", () => {
    expect(widthController).toContain('.p-splitter, [data-pc-name="splitter"]');
    expect(widthController).toContain("parent.children");
    expect(widthController).toContain('classList.contains("side-bar-panel")');
    expect(widthController).toContain(
      "candidate.classList.contains(ownerClass)",
    );
    expect(widthController).toContain("containsGraphCanvas(candidate)");
    expect(widthController).toContain("graphCanvasSelector");
    expect(widthController).not.toContain(
      'querySelectorAll<HTMLElement>(".side-bar-panel, .p-splitterpanel")',
    );
    expect(widthController).not.toContain(
      "hostOwner.parentElement.querySelector",
    );
  });

  it("keeps baseline visual capture free of an extra graph rerender", () => {
    expect(supportedHostShell).toContain(
      "await applyLayoutCell(baselineCell, { rerender: false });",
    );
    expect(supportedHostShell).toContain(
      "options: Readonly<{ rerender?: boolean }>",
    );
  });

  it("keeps constrained no-opposite baseline captures above the host floor", () => {
    expect(supportedHostShell).toContain(
      "const baselinePanelWidth = Math.min(",
    );
    expect(supportedHostShell).toContain("cell.viewportWidth - 58,");
    expect(supportedHostShell).toContain("panelWidth: baselinePanelWidth,");
    expect(supportedHostShell).toContain(
      "requestedPanelWidth: baselinePanelWidth,",
    );
    expect(supportedHostShell).toContain(
      "await setPanelWidth(baselinePanelWidth);",
    );
    expect(supportedHostShell).toContain("oppositePanel: false,");
    expect(supportedHostShell).toContain("panelWidth: 422,");
  });

  it("resets matrix presentation before cancellation and budgets the full host matrix", () => {
    expect(supportedHostShell).toContain(
      "const resetLayoutMatrixPresentation = async (",
    );
    expect(supportedHostShell).toContain(
      'target: "empty-canvas" | "preserve-workspace" | "presentation-only",',
    );
    expect(supportedHostShell).toContain(
      'await captureLayoutMatrix("interactive");\n  await resetLayoutMatrixPresentation("empty-canvas");',
    );
    expect(supportedHostShell).toContain("test.setTimeout(30 * 60_000);");
  });

  it("keeps the browser fixture on the pinned splitter owner topology", () => {
    expect(supportedHostShell).toContain('splitter.className = "p-splitter"');
    expect(supportedHostShell).toContain(
      'panel.className = "p-splitterpanel side-bar-panel"',
    );
    expect(supportedHostShell).toContain(
      'opposite.className = "p-splitterpanel side-bar-panel"',
    );
    expect(supportedHostShell).toContain(
      'central.className = "p-splitterpanel"',
    );
    expect(supportedHostShell).toContain(
      "splitter.append(panel, central, opposite)",
    );
    expect(supportedHostShell).toContain(
      "cell.requestedPanelWidth, cell.panelWidth",
    );
    expect(supportedHostShell).toContain(
      "measurement.actualPanelWidth, diagnostic).toBeLessThan(",
    );
    expect(supportedHostShell).not.toContain(
      'panel.classList.toggle("side-bar-panel"',
    );
    expect(supportedHostShell).not.toContain(
      'panel.classList.toggle("p-splitterpanel"',
    );
  });

  it("binds visual captures to geometry-qualified unique files and hashes", () => {
    expect(supportedHostShell).toContain(
      "${captureCell.viewportWidth}x${captureCell.panelWidth}-requested${captureCell.requestedPanelWidth}",
    );
    expect(supportedHostShell).toContain(
      "new Set(captureManifest.map((capture) => capture.path))",
    );
    expect(supportedHostShell).toContain('createHash("sha256")');
    expect(supportedHostShell).toContain(
      "update(await readFile(capture.path))",
    );
  });

  it("requires non-empty pinned host-owned persistence sentinels", () => {
    for (const token of [
      "const HOST_PERSISTENCE_KEY_FAMILY = [",
      '"unified-sidebar"',
      '"unified-sidebar-right"',
      '"builder-splitter"',
      '"builder-splitter-right"',
      "seedHostPersistenceSentinel",
      "snapshotHostPersistence",
      "hostPersistenceBefore",
      "hostPersistenceAfter",
      "storageSentinelDigest",
      "originalHostPersistence",
    ]) {
      expect(supportedHostShell).toContain(token);
    }
    expect(supportedHostShell).toMatch(
      /seedHostPersistenceSentinel[\s\S]{0,500}localStorage\.setItem/,
    );
    expect(supportedHostShell).toMatch(
      /hostPersistenceBefore[\s\S]{0,900}hostPersistenceAfter[\s\S]{0,900}storageSentinelDigest/,
    );
    expect(supportedHostShell).toContain(
      "expect(Object.keys(hostPersistenceBefore.local)).not.toHaveLength(0)",
    );
    expect(supportedHostShell).toContain(
      "expect(hostPersistenceAfter).toEqual(hostPersistenceBefore)",
    );
  });

  it("binds every layout row to candidate, report, and capture evidence", () => {
    for (const token of [
      "type LayoutEvidenceJoin =",
      "evidenceJoin:",
      "reportContentSha256",
      "canonicalLayoutReportForDigest",
      "hostReport:",
      "baseline:",
      "candidate:",
      "captureManifestSha256",
      "H3_CONTEXT_HOST_REPORT",
    ]) {
      expect(supportedHostShell).toContain(token);
    }
    expect(supportedHostShell).toMatch(
      /evidenceJoin:\s*\{[\s\S]{0,700}candidate:[\s\S]{0,700}reportContentSha256:/,
    );
    expect(supportedHostShell).toMatch(
      /captures:\s*\{[\s\S]{0,500}baseline:[\s\S]{0,500}candidate:/,
    );
    expect(supportedHostShell).toContain(
      "expect(row.evidenceJoin.candidate).toBe(candidate)",
    );
    expect(supportedHostShell).toContain(
      "expect(row.evidenceJoin.reportContentSha256).toBe(reportContentSha256)",
    );
    expect(supportedHostShell).toContain(
      "layoutReport.hostReport.contentSha256",
    );
  });

  it("requires a generic settled screenshot lifecycle for dynamic remounts", () => {
    expect(supportedHostShell).toContain(
      "const captureSettledScreenshot = async (",
    );
    expect(supportedHostShell).toContain("target: Locator,");
    expect(supportedHostShell).toContain(
      "await target.evaluate(async (element) =>",
    );
    expect(supportedHostShell).toContain("element.isConnected");
    expect(supportedHostShell).toContain("requestAnimationFrame");
    expect(supportedHostShell).toContain("await page.screenshot({");
    expect(supportedHostShell).toContain("clip,");
    expect(supportedHostShell).not.toContain(
      'await container.locator(".h3c").screenshot({',
    );
  });

  it("settles live resize against an effective available width", () => {
    expect(supportedHostShell).toContain("const liveResizeRequested =");
    expect(supportedHostShell).toContain("const liveResizeAvailable =");
    expect(supportedHostShell).toContain("const liveResizeTarget =");
    expect(supportedHostShell).toContain(
      "Math.min(Math.max(liveResizeRequested, 704), liveResizeAvailable)",
    );
    expect(supportedHostShell).toContain(
      "await setPanelWidth(liveResizeRequested, liveResizeTarget);",
    );
    expect(supportedHostShell).toContain(
      "await setPanelWidth(cell.panelWidth, cell.panelWidth);",
    );
  });

  it("resets matrix presentation before post-matrix workspace assertions", () => {
    expect(supportedHostShell).toContain(
      'await captureLayoutMatrix("projected");\n  await resetLayoutMatrixPresentation("preserve-workspace");',
    );
  });

  it("requires baseline reset to use an explicit remount or settled lifecycle", () => {
    const resetStart = supportedHostShell.indexOf(
      "const resetLayoutMatrixPresentation = async (",
    );
    const resetEnd = supportedHostShell.indexOf(
      'await captureLayoutMatrix("interactive");',
      resetStart,
    );
    expect(resetStart).toBeGreaterThanOrEqual(0);
    expect(resetEnd).toBeGreaterThan(resetStart);
    const resetBody = supportedHostShell.slice(resetStart, resetEnd);
    expect(resetBody).toMatch(
      /lifecycle:\s*"remount"|captureSettledScreenshot\s*\(/,
    );
  });

  it("requires matrix reset to restore the semantic Any good ideas? / Mode stage", () => {
    const resetStart = supportedHostShell.indexOf(
      "const resetLayoutMatrixPresentation = async (",
    );
    const resetEnd = supportedHostShell.indexOf(
      'await captureLayoutMatrix("interactive");',
      resetStart,
    );
    expect(resetStart).toBeGreaterThanOrEqual(0);
    expect(resetEnd).toBeGreaterThan(resetStart);
    const resetBody = supportedHostShell.slice(resetStart, resetEnd);
    expect(resetBody).toMatch(
      /appModeContainer\.getByRole\(\s*"tab",\s*\{\s*name:\s*"Any good ideas\? \/ Mode",?\s*\}\s*\)/,
    );
    expect(resetBody).toContain("await intentModeTab.click();");
  });

  it("requires matrix reset to settle the semantic Intent stage after the tab click", () => {
    const resetStart = supportedHostShell.indexOf(
      "const resetLayoutMatrixPresentation = async (",
    );
    const resetEnd = supportedHostShell.indexOf(
      'await captureLayoutMatrix("interactive");',
      resetStart,
    );
    expect(resetStart).toBeGreaterThanOrEqual(0);
    expect(resetEnd).toBeGreaterThan(resetStart);
    const resetBody = supportedHostShell.slice(resetStart, resetEnd);
    expect(resetBody).toMatch(
      /await expect\(intentModeTab\)\.toHaveAttribute\(\s*"aria-selected",\s*"true"/,
    );
    expect(resetBody).toMatch(
      /appModeContainer\.locator\(\s*['"]\[role="tabpanel"\]\[data-stage="intent"\]['"]\s*,?\s*\)/,
    );
  });

  it("requires matrix reset to restore an empty-canvas baseline before Intent", () => {
    const resetStart = supportedHostShell.indexOf(
      "const resetLayoutMatrixPresentation = async (",
    );
    const resetEnd = supportedHostShell.indexOf(
      'await captureLayoutMatrix("interactive");',
      resetStart,
    );
    expect(resetStart).toBeGreaterThanOrEqual(0);
    expect(resetEnd).toBeGreaterThan(resetStart);
    const resetBody = supportedHostShell.slice(resetStart, resetEnd);
    expect(resetBody).toContain("await app.loadGraphData({");
    expect(resetBody).toContain("nodes: [],");
    expect(resetBody).toMatch(
      /appModeContainer\.locator\(\s*['"]\[data-shell-reason="empty_canvas"\]['"]\s*,?\s*\)/,
    );
    expect(resetBody).toMatch(
      /await expect\(emptyCanvasReason\)\.toHaveCount\(1\)/,
    );
    expect(resetBody).toMatch(
      /await expect\(emptyCanvasReason\)\.toBeVisible\(\)/,
    );
  });

  it("separates projected workspace restoration from the empty-canvas presentation reset", () => {
    const resetStart = supportedHostShell.indexOf(
      "const resetLayoutMatrixPresentation = async (",
    );
    const resetEnd = supportedHostShell.indexOf(
      'await captureLayoutMatrix("interactive");',
      resetStart,
    );
    expect(resetStart).toBeGreaterThanOrEqual(0);
    expect(resetEnd).toBeGreaterThan(resetStart);
    const resetBody = supportedHostShell.slice(resetStart, resetEnd);
    expect(resetBody).toMatch(
      /target:\s*"empty-canvas"\s*\|\s*"preserve-workspace"\s*\|\s*"presentation-only"/,
    );
    expect(supportedHostShell).toContain(
      'await resetLayoutMatrixPresentation("preserve-workspace");',
    );
    expect(supportedHostShell).toContain(
      'await resetLayoutMatrixPresentation("empty-canvas");',
    );
    expect(resetBody).toContain(
      "const projectedStatus = appModeContainer.locator(",
    );
    expect(resetBody).toContain('[data-shell-status="projected"]');
    expect(resetBody).toContain("await expect(projectedStatus).toHaveCount(1)");
    expect(resetBody).toContain(
      '{ rerender: target !== "preserve-workspace" },',
    );
    expect(resetBody).toContain('if (target === "empty-canvas") {');
    expect(supportedHostShell).toContain("workspace_id");
    expect(supportedHostShell).not.toMatch(
      /captureLayoutMatrix\("projected"\);\s*\n\s*await resetLayoutMatrixPresentation\(\);/,
    );
  });

  it("requires a presentation-only dirty-decision reset before the action probe", () => {
    const resetStart = supportedHostShell.indexOf(
      "const resetLayoutMatrixPresentation = async (",
    );
    const resetEnd = supportedHostShell.indexOf(
      'await captureLayoutMatrix("interactive");',
      resetStart,
    );
    expect(resetStart).toBeGreaterThanOrEqual(0);
    expect(resetEnd).toBeGreaterThan(resetStart);
    const resetBody = supportedHostShell.slice(resetStart, resetEnd);
    expect(resetBody).toMatch(
      /target:\s*"empty-canvas"\s*\|\s*"preserve-workspace"\s*\|\s*"presentation-only"/,
    );
    expect(supportedHostShell).toContain(
      'await captureLayoutMatrix("dirty-decision");\n  await resetLayoutMatrixPresentation("presentation-only");',
    );
    const presentationStart = resetBody.indexOf(
      'if (target === "presentation-only") {',
    );
    expect(presentationStart).toBeGreaterThanOrEqual(0);
    const presentationBody = resetBody.slice(presentationStart);
    expect(presentationBody).toContain('[data-shell-reason="dirty_graph"]');
    // IMPORTANT: pin owned action identities instead of a closed total. New project is an
    // independent valid action, so a button count would turn a product addition into false drift.
    expect(presentationBody).toContain(
      'const actionOwner = appModeContainer.locator(".h3-app-mode-actions")',
    );
    for (const actionName of [
      "New project",
      "Replace canvas and start H3 App Mode",
      "Keep canvas and exit H3 App Mode",
    ])
      expect(presentationBody).toContain(`"${actionName}"`);
    expect(presentationBody).toContain("await expect(action).toHaveCount(1)");
    expect(presentationBody).not.toMatch(/toHaveCount\(2\)/);
    expect(presentationBody).not.toContain("app.loadGraphData({");
  });

  it("requires semantic synchronization around deferred cancellation", () => {
    expect(supportedHostShell).toContain(
      'type AppModePhase = "interactive" | "working" | "cancelled"',
    );
    expect(supportedHostShell).toContain(
      "const awaitAppModePhase = async (expected: AppModePhase)",
    );
    expect(supportedHostShell).toContain("__h3ReleaseCancellationGate");
    expect(supportedHostShell).toContain('await awaitAppModePhase("working")');
    expect(supportedHostShell).toContain("__h3CancellationQueueCount");
    expect(supportedHostShell).not.toContain(
      'await awaitAppModePhase("cancelled")',
    );
    expect(supportedHostShell).not.toContain("setTimeout(resolve, 750)");
  });

  it("requires a locale-neutral semantic phase probe", () => {
    expect(supportedHostShell).toContain(
      "const phaseLocator = appModeContainer.locator(",
    );
    expect(supportedHostShell).toContain(
      '`[data-shell-status="${expected}"]`,',
    );
    expect(supportedHostShell).toContain(
      "await expect(phaseLocator).toHaveCount(1)",
    );
    expect(supportedHostShell).toContain(
      "await expect(phaseLocator).toBeVisible()",
    );
    expect(supportedHostShell).not.toContain(
      'appModeContainer.getByRole("status").textContent()',
    );
  });

  it("requires a locale-neutral cancellation action probe", () => {
    expect(supportedHostShell).toContain(
      "const cancelAction = appModeContainer.locator(",
    );
    expect(supportedHostShell).toContain('[data-h3-focus-key="app-cancel"]');
    expect(supportedHostShell).not.toContain(
      '.h3-app-mode-actions button[type="button"]:not([disabled])',
    );
    expect(supportedHostShell).toContain(
      "await expect(cancelAction).toHaveCount(1)",
    );
    expect(supportedHostShell).toContain(
      "await expect(cancelAction).toBeVisible()",
    );
    expect(supportedHostShell).toContain("await cancelAction.click()");
    expect(supportedHostShell).not.toContain(
      'getByRole("button", { name: "Cancel App Mode" })',
    );
  });

  it("requires a locale-neutral cancellation reason marker", () => {
    expect(metadata).toContain("data-shell-reason={");
    expect(metadata).toContain('state.status === "interactive"');
    expect(metadata).toContain('state.reason ?? ""');
    expect(supportedHostShell).toContain(
      "const cancellationReason = appModeContainer.locator(",
    );
    expect(supportedHostShell).toContain('[data-shell-reason="cancelled"]');
    expect(supportedHostShell).toContain(
      "await expect(cancellationReason).toHaveCount(1)",
    );
    expect(supportedHostShell).toContain(
      "await expect(cancellationReason).toBeVisible()",
    );
  });

  it("does not synchronize cancellation on localized copy", () => {
    expect(supportedHostShell).toContain(
      "const cancellationReason = appModeContainer.locator(",
    );
    expect(supportedHostShell).toContain('[data-shell-reason="cancelled"]');
    expect(supportedHostShell).not.toMatch(
      /appModeContainer\.getByText\(\s*["`]The run was cancelled\./,
    );
  });

  it("resets layout presentation before post-cancellation graph refresh", () => {
    expect(supportedHostShell).toContain(
      'await resetLayoutMatrixPresentation("empty-canvas", "cancelled");',
    );
    expect(supportedHostShell).toContain(
      'await captureLayoutMatrix("cancelled");',
    );
    expect(
      supportedHostShell.indexOf('await captureLayoutMatrix("cancelled");'),
    ).toBeLessThan(
      supportedHostShell.indexOf(
        'await resetLayoutMatrixPresentation("empty-canvas", "cancelled");',
      ),
    );
    expect(supportedHostShell).toContain(
      'getByRole("textbox", { name: "Any good ideas?" })',
    );
  });

  it("preserves projected state before measuring layout cells", () => {
    expect(supportedHostShell).toContain(
      'await applyLayoutCell(cell, { rerender: state !== "projected" });',
    );
  });

  it("guards focus containment by the declared state target contract", () => {
    expect(supportedHostShell).toMatch(/focusTargetRequired:\s*boolean/);
    expect(supportedHostShell).toMatch(
      /interactive:\s*\{[\s\S]{0,300}focusTargetRequired:\s*true/,
    );
    expect(supportedHostShell).toMatch(
      /projected:\s*\{[\s\S]{0,300}focusTargetRequired:\s*false/,
    );
    expect(supportedHostShell).toMatch(
      /if \(contract\.focusTargetRequired\)[\s\S]{0,220}focusContainedInPanel/,
    );
  });

  it("binds cancellation to the pre-cancel graph identity and count", () => {
    const preCancellationMarker =
      "const preCancellationGraph = await page.evaluate(async () =>";
    const cancelClickMarker = "await cancelAction.click();";
    expect(supportedHostShell).toContain(preCancellationMarker);
    expect(supportedHostShell).toContain("graph_fingerprint:");
    expect(supportedHostShell).toContain("node_count:");
    expect(supportedHostShell.indexOf(preCancellationMarker)).toBeLessThan(
      supportedHostShell.indexOf(cancelClickMarker),
    );
    expect(supportedHostShell).toMatch(
      /expect\(cancellationReceipt\.node_count\)[\s\S]{0,160}preCancellationGraph\.node_count/,
    );
    expect(supportedHostShell).toMatch(
      /expect\(cancellationReceipt\.graph_fingerprint\)[\s\S]{0,160}preCancellationGraph\.graph_fingerprint/,
    );
    expect(supportedHostShell).not.toContain(
      "expect(cancellationReceipt.node_count).toBe(0)",
    );
  });

  it("requires direction-neutral live resize with positive restoration", () => {
    expect(supportedHostShell).toContain(
      'if (cell.variant === "constrained-floor")',
    );
    expect(supportedHostShell).toContain(
      "expect(measurement.liveResizeTo, diagnostic).not.toBe(\n      measurement.liveResizeFrom,\n    );",
    );
    expect(supportedHostShell).toContain(
      "expect(measurement.liveResizeTo, diagnostic).toBeGreaterThan(0);",
    );
    expect(supportedHostShell).not.toContain(
      "expect(measurement.liveResizeTo, diagnostic).toBeGreaterThanOrEqual(",
    );
  });

  it("releases a cancelled projection quarantine only after a graph identity change", () => {
    expect(registration).toMatch(
      /onGraph\(inspection(?:,\s*source = "graph")?\)[\s\S]*?releaseProjectionQuarantineIfGraphChanged\(\)[\s\S]*?cancelledProjectionSuppression === undefined/,
    );
  });

  it("requires executed provenance before retaining a changed model-free graph", () => {
    expect(registration).toMatch(
      /source === "executed"[\s\S]*?graphChangedDuringRun[\s\S]*?executedGraphRefresh = \{/,
    );
    expect(registration).toContain(
      'if (source === "graph") session.executedGraphRefresh = undefined',
    );
  });

  it("keeps no-ID cancellation quarantine through native preference", () => {
    expect(appModeSession).toMatch(
      /function chooseNative\(\)[\s\S]*?cancelledProjectionSuppression === undefined[\s\S]*?ignoreProjectionUntilGraphRefresh = false/,
    );
    expect(registration).toMatch(
      /if \(source === "graph"\)\s*actions\.releaseProjectionQuarantineIfGraphChanged\(\)/,
    );
  });

  it("quarantines late projections after a failed App Mode transaction", () => {
    expect(appModeSession).toMatch(
      /if \(\s*safeError\.code === "compile_failed" \|\|\s*safeError\.code === "queue_failed" \|\|\s*safeError\.code === "execution_failed" \|\|\s*safeError\.code === "execution_interrupted" \|\|\s*safeError\.code === "stale_graph" \|\|\s*safeError\.code === "rollback_failed" \|\|\s*safeError\.code === "ambiguous_host_ownership"\s*\) \{[\s\S]*?cancelledProjectionSuppression =\s*actions\.currentProjectionSuppression\(\);[\s\S]*?ignoreProjectionUntilGraphRefresh = true;/,
    );
  });

  it("retains a bounded duplicate-projection prompt quarantine", () => {
    expect(registration).toMatch(
      /acceptedProjectionPromptIds\.has\(\s*projection\.correlation\.prompt_id,?\s*\)/,
    );
    expect(registration).toMatch(
      /rememberAcceptedProjectionPromptId\(\s*projection\.correlation\.prompt_id,?\s*\)/,
    );
    expect(correlation).toMatch(
      /while \(session\.acceptedProjectionPromptIds\.size > 32\)/,
    );
  });

  it("defers only the exact early App Mode prompt until queue identity arrives", () => {
    expect(registration).toMatch(
      /pending\.result === undefined[\s\S]*?deferredAppModeProjections\.set\(\s*projection\.correlation\.prompt_id/,
    );
    expect(appModeSession).toMatch(
      /deferredAppModeProjections\.get\(\s*result\.queuePromptId,?\s*\)[\s\S]*?clearDeferredAppModeProjections\(run\)[\s\S]*?deferred\?\.accept\(\)/,
    );
    expect(registration).toMatch(
      /while \(session\.deferredAppModeProjections\.size > 8\)/,
    );
  });

  it("requires App Mode provenance for an incomplete executed rescan", () => {
    expect(registration).toMatch(
      /isUnverifiedModelFreeProjection\(\s*graphContext,[\s\S]*?pending\?\.run,[\s\S]*?executedGraphRefresh,[\s\S]*?return;/,
    );
  });
});
