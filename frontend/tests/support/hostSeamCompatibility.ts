import rawTransition from "../../../governance/contracts/host_seam_census_transition_v1.json" with { type: "json" };
import rawT02Transition from "../../../governance/contracts/host_seam_census_transition_t02_v1.json" with { type: "json" };
import rawT03Transition from "../../../governance/contracts/host_seam_census_transition_t03_v1.json" with { type: "json" };
import rawT04Transition from "../../../governance/contracts/host_seam_census_transition_t04_v1.json" with { type: "json" };
import rawT05Transition from "../../../governance/contracts/host_seam_census_transition_t05_v1.json" with { type: "json" };
import rawT06Transition from "../../../governance/contracts/host_seam_census_transition_t06_v1.json" with { type: "json" };
import rawT07Transition from "../../../governance/contracts/host_seam_census_transition_t07_v1.json" with { type: "json" };
import rawT08Transition from "../../../governance/contracts/host_seam_census_transition_t08_v1.json" with { type: "json" };
import rawT09Transition from "../../../governance/contracts/host_seam_census_transition_t09_v1.json" with { type: "json" };
import rawT10Transition from "../../../governance/contracts/host_seam_census_transition_t10_v1.json" with { type: "json" };
import rawT11Transition from "../../../governance/contracts/host_seam_census_transition_t11_v1.json" with { type: "json" };
import rawManagedQualificationTransition from "../../../governance/contracts/host_seam_census_transition_managed_qualification_v1.json" with { type: "json" };
import rawT13Transition from "../../../governance/contracts/host_seam_census_transition_t13_v1.json" with { type: "json" };
import rawT14Transition from "../../../governance/contracts/host_seam_census_transition_t14_v1.json" with { type: "json" };
import rawT15Transition from "../../../governance/contracts/host_seam_census_transition_t15_v1.json" with { type: "json" };
import rawT14ReleaseTransition from "../../../governance/contracts/host_seam_census_transition_t14_release_v1.json" with { type: "json" };
import rawT17Transition from "../../../governance/contracts/host_seam_census_transition_t17_v1.json" with { type: "json" };
import rawModalKeyboardTransition from "../../../governance/contracts/host_seam_census_transition_modal_keyboard_v1.json" with { type: "json" };
import rawWorkspaceStateTransition from "../../../governance/contracts/host_seam_census_transition_workspace_state_v1.json" with { type: "json" };
import rawRetainedMediaTransition from "../../../governance/contracts/host_seam_census_transition_retained_media_v1.json" with { type: "json" };
import rawProjectPersistenceTransition from "../../../governance/contracts/host_seam_census_transition_project_persistence_v1.json" with { type: "json" };
import rawPerceptionHostTransition from "../../../governance/contracts/host_seam_census_transition_perception_host_v1.json" with { type: "json" };
import rawReferenceCropTransition from "../../../governance/contracts/host_seam_census_transition_reference_crop_v1.json" with { type: "json" };
import rawFrameSourcesTransition from "../../../governance/contracts/host_seam_census_transition_frame_sources_v1.json" with { type: "json" };
import rawFilmDownloadTransition from "../../../governance/contracts/host_seam_census_transition_film_download_v1.json" with { type: "json" };
import rawClipTransitionTransition from "../../../governance/contracts/host_seam_census_transition_clip_transition_v1.json" with { type: "json" };
import rawTabSwitchTransition from "../../../governance/contracts/host_seam_census_transition_tab_switch_v1.json" with { type: "json" };
import rawBaseline from "../../../governance/contracts/host_seam_drift_baseline_v1.json" with { type: "json" };
import { verifyHostSeamBaseline } from "./hostSeamDrift";

// IMPORTANT: supported-host and offline preflight share the complete ordered chain.
// A duplicated browser list previously omitted an accepted transition and refused valid census bytes.
export const currentHostSeamTransitions = [
  rawTransition,
  rawT02Transition,
  rawT03Transition,
  rawT04Transition,
  rawT05Transition,
  rawT06Transition,
  rawT07Transition,
  rawT08Transition,
  rawT09Transition,
  rawT10Transition,
  rawT11Transition,
  rawManagedQualificationTransition,
  rawT13Transition,
  rawT14Transition,
  rawT15Transition,
  rawT14ReleaseTransition,
  rawT17Transition,
  rawModalKeyboardTransition,
  rawWorkspaceStateTransition,
  rawRetainedMediaTransition,
  rawProjectPersistenceTransition,
  rawPerceptionHostTransition,
  rawReferenceCropTransition,
  rawFrameSourcesTransition,
  rawFilmDownloadTransition,
  rawClipTransitionTransition,
  rawTabSwitchTransition,
] as const;

export function verifyCurrentHostSeamBaseline(
  censusBytes: Uint8Array,
  fixtureBytes: Uint8Array,
) {
  return verifyHostSeamBaseline(
    rawBaseline,
    censusBytes,
    fixtureBytes,
    currentHostSeamTransitions,
  );
}
