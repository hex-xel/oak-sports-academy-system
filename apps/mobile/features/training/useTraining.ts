import { useEffect, useMemo, useSyncExternalStore } from "react";
import { createOperationId } from "../../lib/operation-id";
import { enrollmentApi } from "../../lib/enrollment-api";
import { createTrainingState } from "./training-state";

/**
 * Bind account-keyed enrollment lifecycle to React, clearing private memory on unmount.
 * @param userId Current verified Student identity; parent also keys the screen by this UUID.
 * @returns Current view state plus explicit bounded checkout/submission/refresh actions.
 * @remarks Initial reads are background; no focus polling or automatic mutation replay.
 * Non-authorizing operation IDs follow the existing Expo Go-compatible UUID pattern.
 */
export function useTraining(userId: string) {
  const controller = useMemo(() => createTrainingState(enrollmentApi, createOperationId), [userId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    controller.setAccount(userId);
    void controller.load();
    return () => controller.setAccount(null);
  }, [controller, userId]);
  return { ...state, refresh: () => controller.load(true), checkout: state.checkout,
    createCheckout: controller.checkout, retryCheckout: controller.retryCheckout, submit: controller.submit, changeChoices: controller.changeChoices,
    moreHistory: controller.moreHistory };
}
