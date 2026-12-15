import { test, type Page } from "@playwright/test";

type BootEvent = { kind: string; name: string; module: string | null };
type Boot = { phase: "html" | "booted"; events: BootEvent[] };
// IMPORTANT: the keys of `Facts`, with `phase` and `events`, are the attachment's closed contract.
// `scripts/browser_ci_evidence.py::boot_diagnostic` requires exactly those keys and refuses the
// whole payload otherwise, so one added field would make the evidence step reject every boot
// failure. Anything new that a reader needs goes into the failure MESSAGE through
// `describeBootFailures`, which the line reporter prints and the evidence step keeps as text.
type Facts = {
  pageErrors: number;
  requestFailures: number;
  mainFrameNavigations: number;
  crashes: number;
  responses: { module: string; status: number }[];
};
type FailedRequest = { label: string; error: string };
const observed = new WeakMap<Page, Facts>();
const failedRequests = new WeakMap<Page, FailedRequest[]>();

function moduleLabel(url: URL): string | null {
  if (url.pathname === "/nleShell.tsx") return "nleShell.tsx";
  const relative = url.pathname.split("/frontend/src/")[1];
  return relative && /^[a-zA-Z0-9_/-]+\.[cm]?[jt]sx?$/.test(relative)
    ? `src/${relative}`
    : null;
}

/**
 * The closed label a failed request carries in a failure message: a harness entry or page, a source
 * module or a pre-bundled dependency of the loopback dev server. Any other request, such as a
 * fixture RPC that a test aborts on purpose, has no label and is never named, so the message names
 * only what can stop a page from booting and never a URL, a query or a path of the host.
 */
function requestLabel(url: URL): string | null {
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
  // The dev server injects these two into every page it serves, so a page that fails to boot can
  // fail on either one before any module of the harness is asked for.
  if (url.pathname === "/@vite/client") return "@vite/client";
  if (url.pathname === "/@react-refresh") return "@react-refresh";
  const dependency =
    /^\/node_modules\/\.vite\/deps\/([a-zA-Z0-9_.-]+\.js)$/.exec(url.pathname);
  if (dependency) return `deps/${dependency[1]}`;
  const entry = /^\/([a-zA-Z0-9_-]+\.(?:[cm]?[jt]sx?|html))$/.exec(
    url.pathname,
  );
  return entry ? entry[1] : moduleLabel(url);
}

function closedErrorText(text: string | undefined): string {
  return text !== undefined && /^net::ERR_[A-Z0-9_]{1,48}$/.test(text)
    ? text
    : "failed";
}

export function observeHarnessBoot(page: Page): void {
  if (observed.has(page)) return;
  const facts: Facts = {
    pageErrors: 0,
    requestFailures: 0,
    mainFrameNavigations: 0,
    crashes: 0,
    responses: [],
  };
  observed.set(page, facts);
  const failed: FailedRequest[] = [];
  failedRequests.set(page, failed);
  const increment = (key: Exclude<keyof Facts, "responses">) => {
    facts[key] = Math.min(1_000_000, facts[key] + 1);
  };
  page.on("pageerror", () => increment("pageErrors"));
  page.on("requestfailed", (request) => {
    increment("requestFailures");
    try {
      const label = requestLabel(new URL(request.url()));
      if (label !== null && failed.length < 32)
        failed.push({
          label,
          error: closedErrorText(request.failure()?.errorText),
        });
    } catch {
      // A diagnostic must never replace the failure it describes.
    }
  });
  page.on("crash", () => increment("crashes"));
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) increment("mainFrameNavigations");
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    const module = moduleLabel(url);
    if (
      response.status() >= 400 &&
      url.origin === new URL(page.url()).origin &&
      module !== null &&
      facts.responses.length < 32
    )
      facts.responses.push({ module, status: response.status() });
  });
}

function listFew(items: readonly string[]): string {
  const shown = items.slice(0, 3).join(", ");
  return items.length > 3 ? `${shown}, +${items.length - 3} more` : shown;
}

/**
 * What the page could not load, in closed words: the module responses of 400 or above and the
 * failed loopback requests of the boot, each with its label and its status or network error. It
 * is empty when nothing was observed, so a message that carries it names the failing call site
 * and a message without it says nothing was seen.
 */
export function describeBootFailures(page: Page): string {
  const responses = (observed.get(page)?.responses ?? []).map(
    (item) => `${item.module} ${item.status}`,
  );
  const failed = (failedRequests.get(page) ?? []).map(
    (item) => `${item.label} ${item.error}`,
  );
  return [
    responses.length > 0 ? `module responses: ${listFew(responses)}` : "",
    failed.length > 0 ? `failed requests: ${listFew(failed)}` : "",
  ]
    .filter((part) => part !== "")
    .join("; ");
}

function bootFailure(page: Page, what: string): Error {
  const detail = describeBootFailures(page);
  return new Error(
    `harness boot failed: ${what}${detail === "" ? "" : ` (${detail})`}`,
  );
}

/**
 * For a spec whose page has no boot sentinel, such as the production harness at `/?mode=production`.
 * Call `observeHarnessBoot(page)` before the first `goto`, and this from an `afterEach` of the
 * spec file when the test failed. It only reads what Playwright already observed, so it cannot
 * hang on a page that never rendered, and it prints one line the line reporter keeps: without it
 * a module that failed to load shows only as a button that never appeared.
 */
export function reportHarnessBootFacts(page: Page): void {
  const facts = observed.get(page);
  if (!facts) return;
  const detail = describeBootFailures(page);
  console.log(
    `harness boot facts: pageErrors=${facts.pageErrors} requestFailures=${facts.requestFailures} crashes=${facts.crashes} mainFrameNavigations=${facts.mainFrameNavigations}${detail === "" ? "" : `; ${detail}`}`,
  );
}

export async function requireHarnessBoot(page: Page): Promise<void> {
  // CRITICAL: the module graph can fail while load succeeds. Classify boot before
  // invoking fixtures or clicking a button that the failed module never created.
  const read = () =>
    page.evaluate(
      () => (window as Window & { __h3HarnessBoot?: Boot }).__h3HarnessBoot,
    );
  try {
    await page.waitForFunction(
      () => {
        const boot = (window as Window & { __h3HarnessBoot?: Boot })
          .__h3HarnessBoot;
        return boot?.phase === "booted" || (boot?.events.length ?? 0) > 0;
      },
      undefined,
      { timeout: 4_000 },
    );
  } catch {
    const boot = await read().catch(() => undefined);
    throw bootFailure(
      page,
      boot === undefined ? "sentinel-missing" : "incomplete",
    );
  }
  const boot = await read();
  if (boot?.phase !== "booted") {
    const kind = boot?.events[0]?.kind;
    throw bootFailure(
      page,
      ["module-error", "window-error", "unhandled-rejection"].includes(
        kind ?? "",
      )
        ? (kind as string)
        : "unknown",
    );
  }
}

export async function harnessBootDiagnostics(page: Page) {
  const facts = observed.get(page);
  if (!facts) return undefined;
  const boot = await page
    .evaluate(
      () => (window as Window & { __h3HarnessBoot?: Boot }).__h3HarnessBoot,
    )
    .catch(() => undefined);
  return {
    ...facts,
    phase: boot?.phase ?? "absent",
    events: boot?.events ?? [],
  };
}

/**
 * Attaches the boot facts to the running test. `openIntegratedShell` calls it where a boot
 * failure is caught, before rethrowing. It never throws.
 *
 * IMPORTANT: do not turn this back into a `test.afterEach` at the top level of this module.
 * Playwright adds a hook to the spec file that is loading when the call runs, and Node evaluates
 * this shared module once per worker, so only the first spec file loaded in each worker had the
 * hook. Every other spec file's failure was reported with no diagnostic at all.
 */
export async function attachHarnessBootDiagnostics(page: Page): Promise<void> {
  try {
    const facts = await harnessBootDiagnostics(page);
    if (!facts) return;
    await test.info().attach("harness-boot-diagnostics", {
      contentType: "application/json",
      body: Buffer.from(JSON.stringify(facts)),
    });
  } catch {
    // A diagnostic must never replace the failure it describes.
  }
}
