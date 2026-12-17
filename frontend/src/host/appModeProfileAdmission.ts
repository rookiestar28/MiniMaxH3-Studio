// Profile observation is lazy and successful observations are cached for one controller.
import {
  familyProfileForTaskMode,
  type GenerationProfile,
  type GenerationTurboLoraStatus,
} from "../contracts/generationProfileCodec";
import { createGenerationProfileClient } from "./generationProfileClient";
import { probeFetchApi, withHostFetchPolicy } from "./hostSeams";
import { admitGenerationProfile } from "./appModeAdmission";
import type {
  AppModeApi,
  AppModeAdmission,
  AppModeProfileLoader,
} from "./appModeContract";

export function createAppModeProfileAdmission(
  api: AppModeApi,
  options: { loadProfile?: AppModeProfileLoader },
) {
  // Bind fetchApi: its route resolver requires the host's this value.
  const fetchApiSeam = probeFetchApi(api);
  const profileClient = createGenerationProfileClient({
    fetchApi:
      fetchApiSeam.status === "ready"
        ? withHostFetchPolicy(fetchApiSeam.value)
        : undefined,
  });
  const loadProfile =
    options.loadProfile ??
    ((signal?: AbortSignal) => profileClient.load(signal));
  // Reuse successful host observations; do not cache a transient refusal.
  let pendingProfile: Promise<GenerationProfile> | undefined;
  // the profile that the cached read resolved to, so the status line can read the host's
  // Lightning LoRA status synchronously at render. It is never fetched on its own: only an
  // admission asks the host, and a refresh or a failed read leaves no answer behind.
  let resolvedProfile: GenerationProfile | undefined;
  const profile = (signal?: AbortSignal): Promise<GenerationProfile> => {
    if (pendingProfile === undefined) {
      const started: Promise<GenerationProfile> = Promise.resolve(
        loadProfile(signal),
      )
        .then((loaded) => {
          // CRITICAL: only the read that is still the current one may publish its answer. A refresh
          // replaces `pendingProfile` while an older read may still be in flight; letting that
          // older read land afterwards would put a stale LoRA status back on screen.
          if (pendingProfile === started) resolvedProfile = loaded;
          return loaded;
        })
        .catch((error: unknown) => {
          pendingProfile = undefined;
          throw error;
        });
      pendingProfile = started;
    }
    return pendingProfile;
  };
  const admission = async (
    taskMode: string,
    settings: { signal?: AbortSignal; refresh?: boolean } = {},
  ): Promise<AppModeAdmission> => {
    if (settings.refresh === true) {
      pendingProfile = undefined;
      resolvedProfile = undefined;
    }
    try {
      return admitGenerationProfile(await profile(settings.signal), taskMode);
    } catch {
      // CRITICAL: fail closed. A host that cannot say whether generation is
      // possible has not qualified it, and guessing here is how a shell queues a
      // graph the host cannot run.
      return {
        status: "refused",
        reason: "profile_unavailable",
        remediation: "upgrade_host",
        unsatisfiedSlots: [],
      };
    }
  };
  /**
   * The host's Lightning LoRA status for the basis of `taskMode`, or `undefined` when no profile has
   * been read or the profile does not name the mode. `undefined` is not a verdict.
   */
  const turboLora = (
    taskMode: string,
  ): GenerationTurboLoraStatus | undefined =>
    resolvedProfile === undefined
      ? undefined
      : familyProfileForTaskMode(resolvedProfile, taskMode)?.turboLora;
  return { admission, turboLora };
}
