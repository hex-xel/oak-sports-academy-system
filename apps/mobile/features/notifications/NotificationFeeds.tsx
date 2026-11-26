import React from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { RegistrationColors as Palette } from "../../constants/theme";
import { OutlineButton } from "../../components/OutlineButton";
import { scheduleDate } from "../../lib/schedule-api";
import type { OutcomeViewState } from "./outcome-state";
import type { ScheduleChangeViewState } from "./schedule-change-state";
import { categoryOutcomes, groupNotifications, notificationSessionDetails } from "./notification-presentation";
import { NotificationCard, NotificationEmpty, notificationStyles as styles } from "./NotificationCards";
import type {BeltViewState} from "../profile/belt-state";
import {initialBeltNotifications} from "../../lib/belts-api";

type FeedActions = { now: number; load: (interactive?: boolean, more?: boolean) => Promise<void> };
function Feedback({ busy, error, stale, seconds, onRetry }: { busy: boolean; error: string | null; stale: boolean; seconds: number; onRetry: () => void }) {
  return <>
    {busy && !stale && <View style={styles.card} accessibilityState={{ busy: true }} accessibilityLiveRegion="polite"><ActivityIndicator color={Palette.forest} /><Text style={styles.body}>Loading updates…</Text></View>}
    {error && <View style={[styles.card, styles.error]} accessibilityLiveRegion="polite"><Text style={styles.heading}>Could not load updates</Text><Text style={styles.body}>{error}</Text>
      {stale && <Text style={styles.body}>Showing your last loaded updates.</Text>}
      <OutlineButton label={seconds > 0 ? `Retry in ${seconds}s` : "Retry updates"} disabled={busy || seconds > 0} onPress={onRetry} />
    </View>}
  </>;
}
function More({ busy, cursor, seconds, onMore }: { busy: boolean; cursor: string | null | undefined; seconds: number; onMore: () => void }) {
  return cursor ? <OutlineButton label={busy ? "Loading…" : "Load older updates"} disabled={busy || seconds > 0} onPress={onMore} /> : null;
}

/**
 * Present Training confirmations or Payment outcomes from the same validated own feed.
 * @param props Account-isolated controller state, display clock, category and explicit loader.
 * @returns Cards/empty/error/older states linking to Training or Profile Payment History.
 * @remarks Uses persisted payment purpose and status.
 */
export function PaymentNotificationFeed({ state, category, now, load,hasOtherUpdates=false }: FeedActions & { state: OutcomeViewState; category: "Training" | "Payment";hasOtherUpdates?:boolean }) {
  const router = useRouter(); const training = () => router.replace("/training");
  const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000));
  const rows = categoryOutcomes(state.page?.items ?? [], category);
  return <View><Feedback busy={state.busy} error={state.error} stale={!!state.page} seconds={seconds} onRetry={() => { void load(true); }} />
    {state.page && rows.length === 0 && !hasOtherUpdates && <NotificationEmpty title={state.page.nextCursor ? "No training confirmations in these updates" : `No ${category.toLowerCase()} updates yet`}
      body={category === "Training" ? "Check your enrollment and payment status in Training." : "Confirmed or rejected payments will appear here after academy review."}
      {...(category === "Training" ? { onTraining: training } : {})} />}
    {groupNotifications(rows, now).map(group => <View key={group.title}><Text accessibilityRole="header" style={styles.section}>{group.title}</Text>
      {group.items.map(item => <NotificationCard key={item.id} createdAt={item.createdAt} today={group.title === "TODAY"}
        rejected={item.status === "Rejected"} icon={category === "Training" ? "clipboard-outline" : "card-outline"}
        title={item.purpose === "RENEWAL" ? `Renewal Payment ${item.status}` : category === "Training" ? "Training Enrollment Confirmed" : `Payment ${item.status}`}
        action={category === "Training" ? "View Training" : "View payment history"}
        onPress={category === "Training" ? training : () => router.replace("/profile/payments")}>
        <Text style={styles.body}>{item.purpose === "RENEWAL" ? (item.status === "Confirmed"
          ? "The academy confirmed this renewal. View Training for your current package and payment history."
          : "This claim did not activate a new package. View payment history for the academy’s explanation.")
          : category === "Training" ? "Your training package payment was confirmed. View Training for your enrollment details."
          : item.status === "Confirmed" ? "Your payment was confirmed by the academy."
          : "No package was activated for this claim. Its reference remains reserved; use a different reference for a new claim."}</Text>
      </NotificationCard>)}
    </View>)}
    <More busy={state.busy} cursor={state.page?.nextCursor} seconds={seconds} onMore={() => { void load(true, true); }} />
  </View>;
}

/**
 * Show the recorded initial belt award in Training using the approved dated notification card.
 * @param props Independently validated belt state, display clock and explicit retry action.
 * @returns One own history link or independent loading/error feedback; no inferred legacy event.
 * @remarks Viewed markers are handled by the focused parent only after a successful visible read.
 */
export function BeltNotificationFeed({state,now,load}:{state:BeltViewState;now:number;load:()=>Promise<void>}){
  const router=useRouter(),seconds=Math.max(0,Math.ceil((state.retryAt-now)/1000));
  const items=state.record ? initialBeltNotifications(state.record) : [];
  return <View>
    <Feedback busy={state.busy} error={state.error} stale={!!state.record} seconds={seconds} onRetry={()=>{void load();}} />
    {groupNotifications(items,now).map(group=><View key={group.title}>
      <Text accessibilityRole="header" style={styles.section}>{group.title}</Text>
      {group.items.map(item=><NotificationCard key={item.id} title="White Belt awarded" createdAt={item.createdAt} today={group.title==="TODAY"}
        icon="ribbon-outline" action="View belt record" onPress={()=>router.replace("/profile/belts")}>
        <Text style={styles.body}>Your first Module 1 payment was confirmed. Your White Belt has been recorded.</Text>
      </NotificationCard>)}
    </View>)}
  </View>;
}

/**
 * Present the independent own schedule-event feed using notifications.png card conventions.
 * @param props Account-isolated state, display clock and explicit loader.
 * @returns Recorded assignment/change/cancellation history and date-selected Schedule links.
 * @remarks No reminders, session-ordinal counts, attendance results or read receipts are inferred.
 */
export function ScheduleNotificationFeed({ state, now, load }: FeedActions & { state: ScheduleChangeViewState }) {
  const router = useRouter(); const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000));
  return <View><Feedback busy={state.busy} error={state.error} stale={!!state.page} seconds={seconds} onRetry={() => { void load(true); }} />
    {state.page?.items.length === 0 && <NotificationEmpty title="No schedule updates yet" body="Published assignments and schedule changes will appear here." />}
    {groupNotifications(state.page?.items ?? [], now).map(group => <View key={group.title}><Text accessibilityRole="header" style={styles.section}>{group.title}</Text>
      {group.items.map(item => <NotificationCard key={item.id} title={item.kind === "Assigned" ? "Schedule confirmed" : item.kind === "Changed" ? "Schedule changed" : "Session cancelled"}
        icon={item.kind === "Cancelled" ? "close-circle-outline" : "calendar-outline"} rejected={item.kind === "Cancelled"} today={group.title === "TODAY"}
        createdAt={item.createdAt} action="View class schedule" onPress={() => router.replace({ pathname: "/schedule", params: { date: scheduleDate(item.after.startsAt) } })}>
        <Text style={styles.detail}>{notificationSessionDetails(item.after).label}</Text>
        {item.before && <Text style={styles.body}>Previously: {notificationSessionDetails(item.before).interval}</Text>}
        <Text style={styles.body}>{item.before ? "Updated: " : ""}{notificationSessionDetails(item.after).interval}</Text>
        <Text style={styles.body}>Coach: {item.after.coachName}</Text>
        <Text style={styles.body}>Training area: {item.after.areaName}</Text>
        {item.after.cancellationReason && <Text style={styles.body}>Reason: {item.after.cancellationReason}</Text>}
      </NotificationCard>)}
    </View>)}
    <More busy={state.busy} cursor={state.page?.nextCursor} seconds={seconds} onMore={() => { void load(true, true); }} />
  </View>;
}
