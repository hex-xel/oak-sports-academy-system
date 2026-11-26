import { useEffect, useMemo, useSyncExternalStore } from "react";
import { createStudentHomeState } from "./home-state";

/**
 * Bind the testable Home lifecycle to a current-account React component.
 * @param userId Current verified identity; the parent additionally keys the screen by ID.
 * @returns Current view state and an explicit user-initiated refresh/retry action.
 * @remarks Cleanup immediately clears memory and invalidates pending replies. Mount
 * loads are background, with no focus polling or interval-based session renewal.
 */
export function useStudentHome(userId: string) {
  const controller = useMemo(() => createStudentHomeState(), [userId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    controller.setAccount(userId);
    void controller.load("background");
    return () => controller.setAccount(null);
  }, [controller, userId]);
  return { ...state, refresh: () => controller.load("interactive") };
}
