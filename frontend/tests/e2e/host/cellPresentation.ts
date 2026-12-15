// How a layout-matrix cell takes effect on the page, and the proof that it did (planner ruling
// REPLY-2201). The page functions are serialised into the browser by `page.evaluate`, so each one
// must stay self-contained.

export type HostThemeSignal = Readonly<{
  dark: boolean;
  colorScheme: string;
}>;

export type CellPresentation = Readonly<{ locale: string; theme: string }>;

export type RenderedPresentation = Readonly<{
  locale: string | null;
  theme: string | null;
}>;

export function readHostThemeSignal(): HostThemeSignal {
  const html = document.documentElement;
  return {
    dark: html.classList.contains("dark-theme"),
    colorScheme: html.style.colorScheme,
  };
}

// IMPORTANT: the product takes its theme from the host's signals on <html>, the `dark-theme` class
// first and then `color-scheme` (`host/hostTheme.ts`). An attribute the product does not read
// leaves every "light" cell dark while the row claims light.
export function setHostThemeSignal(
  next: "dark" | "light" | HostThemeSignal,
): void {
  const html = document.documentElement;
  const signal =
    typeof next === "string"
      ? { dark: next === "dark", colorScheme: next }
      : next;
  html.classList.toggle("dark-theme", signal.dark);
  html.style.colorScheme = signal.colorScheme;
}

/** What the mounted root says it renders. */
export function readRenderedPresentation(): RenderedPresentation {
  const root = document.querySelector("#h3-context-e2e-container .h3c");
  return {
    locale: root?.getAttribute("lang") ?? null,
    theme: root?.getAttribute("data-h3-host-theme") ?? null,
  };
}

export function presentationMismatch(
  cell: CellPresentation,
  rendered: RenderedPresentation,
): string[] {
  return (["locale", "theme"] as const)
    .filter((axis) => rendered[axis] !== cell[axis])
    .map(
      (axis) =>
        `${axis}: cell ${cell[axis]}, rendered ${rendered[axis] ?? "absent"}`,
    );
}
