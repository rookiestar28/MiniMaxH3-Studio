import { defineConfig } from "@playwright/test";

export function resolveDriftPlaywrightOutput(
  environment: Readonly<{ H3_CONTEXT_DRIFT_PLAYWRIGHT_OUTPUT?: string }>,
): string {
  return (
    environment.H3_CONTEXT_DRIFT_PLAYWRIGHT_OUTPUT ??
    "test-results/host-seam-drift"
  );
}

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "journeys/hostSeams/hostSeamDrift.spec.ts",
  outputDir: resolveDriftPlaywrightOutput(process.env),
  fullyParallel: false,
  retries: 0,
  workers: 1,
  preserveOutput: "never",
  timeout: 60_000,
  expect: { timeout: 30_000 },
  use: {
    headless: true,
    viewport: { width: 1280, height: 900 },
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  reporter: [["line"]],
});
