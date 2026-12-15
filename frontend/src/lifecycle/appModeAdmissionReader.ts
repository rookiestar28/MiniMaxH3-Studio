// The sidebar's synchronous read of a task mode's App Mode admission. A render asks; the first ask for
// a draft revision starts the host read in the background and answers undefined until it lands.
import type { AppModeAdmission } from "../host/appMode";
import type { ShellRuntime } from "./shellSession";

export function createAppModeAdmissionReader(ctx: ShellRuntime) {
  const { session, deps, actions } = ctx;
  return function currentAppModeAdmission(
    taskMode: string,
  ): AppModeAdmission | undefined {
    const known = session.appModeAdmissions.get(taskMode);
    if (known !== undefined) return known;
    if (
      !session.appModeAdmissionsPending.has(taskMode) &&
      session.appModeAdmissionAttemptRevision.get(taskMode) !==
        session.appModeDraftRevision
    ) {
      session.appModeAdmissionAttemptRevision.set(
        taskMode,
        session.appModeDraftRevision,
      );
      session.appModeAdmissionsPending.add(taskMode);
      void deps.appModeController.admission(taskMode).then(
        (value) => {
          session.appModeAdmissionsPending.delete(taskMode);
          // A host that could not be asked is not a decision, so it is not cached:
          // caching it would leave the sidebar refusing for the rest of the
          // session over one unreachable read. The next render asks again, and no
          // re-render is requested here so the retry cannot spin.
          if (
            value.status === "refused" &&
            value.reason === "profile_unavailable"
          )
            return;
          session.appModeAdmissions.set(taskMode, value);
          actions.renderCurrent();
        },
        () => {
          session.appModeAdmissionsPending.delete(taskMode);
        },
      );
    }
    return undefined;
  };
}
