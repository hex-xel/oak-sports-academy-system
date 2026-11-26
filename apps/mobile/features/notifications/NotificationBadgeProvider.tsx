import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { AppState } from "react-native";
import * as SecureStore from "expo-secure-store";
import { useAuth } from "../../lib/auth-context";
import { api } from "../../lib/api";
import { fetchPaymentOutcomes } from "../../lib/payment-outcomes-api";
import { fetchScheduleChanges } from "../../lib/schedule-changes-api";
import { fetchEvaluationChanges } from "../../lib/evaluation-changes-api";
import {fetchStudentBeltRecord,initialBeltNotifications} from "../../lib/belts-api";
import {fetchModuleChecklists} from "../../lib/module-checklists-api";
import {fetchAttendanceNotifications} from "../../lib/attendance-notifications-api";
import { categoryOutcomes } from "./notification-presentation";
import { hasUnreadNotifications, newestNotification, notificationTabUnread,parseSeenNotifications, type SeenNotifications, type UnreadCategory,type NotificationTab } from "./unread-state";

type Badge = { unread: boolean; tabs:Readonly<Record<NotificationTab,boolean>>;viewed: (category: UnreadCategory, stamp: number) => void };
const emptyBadge:Badge={unread:false,tabs:notificationTabUnread({},{}),viewed:()=>{}};
const Context = createContext<Badge>(emptyBadge);

/** Share one badge observer across Student routes; clear memory on account changes. */
export function NotificationBadgeProvider({ children }: { children: React.ReactNode }) {
  const state = useAuth();
  const userId = state.status === "signedIn" && !state.logoutPending && !state.logoutCleanupFailed && state.user?.role === "STUDENT" && state.user.status === "ACTIVE" ? state.user.id : null;
  return userId ? <AccountBadge key={userId} userId={userId}>{children}</AccountBadge> : <Context.Provider value={emptyBadge}>{children}</Context.Provider>;
}

function AccountBadge({ userId, children }: { userId: string; children: React.ReactNode }) {
  const key = `oak.notifications.seen.${userId}`;
  const [latest, setLatest] = useState<SeenNotifications>({});
  const [seen, setSeen] = useState<SeenNotifications>({});
  const [ready, setReady] = useState(false);
  const seenRef = useRef<SeenNotifications>({});
  const queuedViews = useRef<SeenNotifications>({});
  const writes = useRef(Promise.resolve());
  const persist = useCallback((value: SeenNotifications) => {
    // Serialize writes so a slower old save cannot replace a newer viewed marker.
    writes.current = writes.current.catch(() => {}).then(() => SecureStore.setItemAsync(key, JSON.stringify(value))).catch(() => {});
  }, [key]);
  useEffect(() => {
    let alive = true; let busy = false;
    void SecureStore.getItemAsync(key).then(raw => {
      if (!alive) return;
      const restored = parseSeenNotifications(raw);
      for (const [category, stamp] of Object.entries(queuedViews.current)) {
        const name = category as UnreadCategory;
        restored[name] = Math.max(restored[name] ?? 0, stamp);
      }
      seenRef.current = restored; setSeen(restored); setReady(true);
      if (Object.keys(queuedViews.current).length) persist(restored);
    }).catch(() => { if (alive) { seenRef.current = queuedViews.current; setSeen(queuedViews.current); setReady(true); } });
    const refresh = async () => {
      if (!alive || busy || AppState.currentState !== "active") return;
      busy = true;
      const results = await Promise.allSettled([
        fetchPaymentOutcomes(userId), fetchScheduleChanges(userId),
        api.request("/student/free-trial-result", "GET") as Promise<{ studentId: string; assessment: { approvedAt: string } | null }>,
        fetchEvaluationChanges(userId),
        fetchStudentBeltRecord(userId,()=>alive),
        fetchModuleChecklists(userId,()=>alive),
        fetchAttendanceNotifications(userId,null,false,()=>alive),
      ]);
      if (alive) setLatest(previous => {
        const next = { ...previous };
        const [payments, schedule, assessment, evaluations,belts,checklists,attendance] = results;
        if (payments?.status === "fulfilled") {
          next.Payment = newestNotification(payments.value.items);
          next.Training = newestNotification(categoryOutcomes(payments.value.items, "Training"));
        }
        if (schedule?.status === "fulfilled") next.Schedule = newestNotification(schedule.value.items);
        if (evaluations?.status === "fulfilled") next.Evaluation = newestNotification(evaluations.value.items);
        if(belts?.status==="fulfilled") next.Belt=newestNotification(initialBeltNotifications(belts.value));
        if(checklists?.status==="fulfilled") next.Checklist=newestNotification(checklists.value.items.map(item=>({createdAt:item.recordedAt})));
        if(attendance?.status==="fulfilled") next.Attendance=newestNotification(attendance.value.items);
        if (assessment?.status === "fulfilled" && assessment.value.studentId === userId) {
          next.Assessment = newestNotification(assessment.value.assessment ? [{ createdAt: assessment.value.assessment.approvedAt }] : []);
        }
        return next;
      });
      busy = false;
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, 60_000);
    const subscription = AppState.addEventListener("change", status => { if (status === "active") void refresh(); });
    return () => { alive = false; clearInterval(timer); subscription.remove(); };
  }, [key, userId, persist]);
  const viewed = useCallback((category: UnreadCategory, stamp: number) => {
    if (!Number.isSafeInteger(stamp) || stamp <= 0) return;
    queuedViews.current[category] = Math.max(queuedViews.current[category] ?? 0, stamp);
    if (!ready || stamp <= (seenRef.current[category] ?? 0)) return;
    const next = { ...seenRef.current, [category]: stamp };
    seenRef.current = next; setSeen(next); persist(next);
  }, [ready, persist]);
  const value = useMemo(() => ({ unread: ready && hasUnreadNotifications(latest, seen),
    tabs:ready ? notificationTabUnread(latest,seen) : emptyBadge.tabs,viewed }), [ready, latest, seen, viewed]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Read the shared Student badge and report successfully displayed category timestamps. */
export function useNotificationBadge(): Badge { return useContext(Context); }
