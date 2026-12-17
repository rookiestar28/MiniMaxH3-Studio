import type { ProjectPlanning } from "../contracts/projectDocumentCodec";
import { isSeededUserIntent } from "../components/H3Sidebar";

/**
 * What the user typed that only this page holds. A seeded intent reads as empty: it follows the
 * locale by itself, so comparing it literally would report a language change as an edit.
 */
export function draftContent(planning: ProjectPlanning, title: string): string {
  return JSON.stringify([
    isSeededUserIntent(planning.intent) ? "" : planning.intent,
    planning.script,
    planning.target_seconds,
    planning.policy,
    planning.shots,
    title,
  ]);
}
