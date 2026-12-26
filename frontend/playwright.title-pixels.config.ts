import config from "./playwright.config";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  ...config,
  testMatch: ["journeys/titlePixelParity.spec.ts"],
  // CRITICAL: a time budget for slow CPUs, not a parity bound. Each 1080 px half-line case compares
  // three frames pixel by pixel: about 6.5 s a frame on x86-64 and 24 s on a 6-core ARM64 machine,
  // where the base configuration's 60 s cut all four before their last frame's checks. The spec's
  // 2 px bound is unchanged; do not fall back to the base value.
  timeout: 180_000,
});
