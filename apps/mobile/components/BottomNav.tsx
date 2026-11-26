import React from "react";
import { View, Text, StyleSheet, TouchableOpacity, useWindowDimensions } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { Colors, Typography, RegistrationColors as Palette } from "../constants/theme";
import { useNotificationBadge } from "../features/notifications/NotificationBadgeProvider";

/** Approved five-tab order shared by the implemented Student destinations. */
export type NavTabKey = "home" | "training" | "schedule" | "notifications" | "profile";
/** Active tab and feedback for destinations whose backend/UI is not connected yet. */
export interface BottomNavProps {
  activeTab: NavTabKey;
  onUnavailableSelection?: (tab: Exclude<NavTabKey, "home">) => void;
}
const tabs: ReadonlyArray<{ key: NavTabKey; label: string; icon: React.ComponentProps<typeof Ionicons>["name"] }> = [
  { key: "home", label: "Home", icon: "home-outline" },
  { key: "training", label: "Training", icon: "pulse-outline" },
  { key: "schedule", label: "Schedule", icon: "calendar-outline" },
  { key: "notifications", label: "Notifications", icon: "notifications-outline" },
  { key: "profile", label: "Profile", icon: "person-outline" },
];

/**
 * Render the gold-filled selected tab with a high-contrast navy foreground.
 * @param props Active destination and safe feedback for still unavailable sections.
 * @returns Five equally sized, accessible tabs above the Android/iOS system safe area.
 * @remarks Top-level tabs replace sibling routes; Profile opens Attendance as a separate detail route.
 * Normal labels fit one line; enlarged accessibility text wraps without moving individual icons upward.
 * Reads the shared notification dot; the provider owns background reads and viewed markers.
 */
export function BottomNav({ activeTab, onUnavailableSelection }: BottomNavProps): React.JSX.Element {
  const router = useRouter();
  const { unread } = useNotificationBadge();
  const insets = useSafeAreaInsets();
  const { fontScale } = useWindowDimensions();
  const enlargedText = fontScale > 1;
  const select = (tab: NavTabKey) => {
    if (tab === activeTab) return;
    if (tab === "home") router.replace("/");
    else if (tab === "training") router.replace("/training");
    else if (tab === "notifications") router.replace("/notifications");
    else if (tab === "schedule") router.replace("/schedule");
    else if (tab === "profile") router.replace("/profile");
    else onUnavailableSelection?.(tab);
  };
  return <View style={[styles.container, { paddingBottom: Math.max(0, insets.bottom), paddingLeft: insets.left, paddingRight: insets.right }]}>
    {tabs.map(tab => {
      const active = tab.key === activeTab;
      return <TouchableOpacity key={tab.key} style={[styles.tab, active && styles.active]} activeOpacity={0.8}
        accessibilityRole="tab" accessibilityLabel={`${tab.label} tab${tab.key === "notifications" && unread ? ", unread notifications" : ""}`} accessibilityState={{ selected: active }}
        onPress={() => select(tab.key)}>
        <View style={styles.icon} accessible={false}>
          <Ionicons name={tab.icon} size={22} color={Palette.navy} accessible={false} />
          {tab.key === "notifications" && unread && <View style={styles.dot} />}
        </View>
        <Text style={[styles.label, active && styles.activeLabel]} numberOfLines={enlargedText ? 0 : 1}
          adjustsFontSizeToFit={!enlargedText} minimumFontScale={0.85} textBreakStrategy="balanced" android_hyphenationFrequency="full">
          {enlargedText && tab.key === "notifications" ? "Notifi\u00adcations" : tab.label}
        </Text>
      </TouchableOpacity>;
    })}
  </View>;
}
const styles = StyleSheet.create({
  icon: { width: 26, height: 22, alignItems: "center" },
  dot: { position: "absolute", right: 0, top: -2, width: 8, height: 8, borderRadius: 4, backgroundColor: Palette.navy, borderWidth: 1, borderColor: Palette.card },
  container: { flexDirection: "row", backgroundColor: Palette.card, borderTopWidth: 1, borderTopColor: Palette.divider, alignItems: "stretch" },
  tab: { flex: 1, minWidth: 0, minHeight: 56, alignItems: "center", justifyContent: "flex-start", paddingVertical: 8, paddingHorizontal: 2 },
  active: { backgroundColor: Colors.brandGold },
  label: { width: "100%", marginTop: 4, fontSize: 10, fontWeight: Typography.fontWeight.medium, color: Palette.navy, textAlign: "center" },
  activeLabel: { color: Palette.navy, fontWeight: Typography.fontWeight.bold },
});
