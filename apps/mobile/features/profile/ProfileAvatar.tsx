import React, { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from "react-native";
import { useFocusEffect } from "expo-router";
import { Colors, RegistrationColors as Palette, Typography, Spacing } from "../../constants/theme";
import { createProfilePhotoState } from "./profile-photo-state";

/**
 * Show the Student's private 2x2 photo in the approved circular gold-bordered Profile avatar.
 * @param props Verified route owner and visible name for initials when a photo is absent/unavailable.
 * @returns Accessible photo/loading/initials/error/retry states; the academy logo is not used as a portrait.
 * @remarks Clears on focus loss/account switch, with no persistent image cache or external image URL.
 */
export function ProfileAvatar({ userId, name }: { userId: string; name: string }): React.JSX.Element {
  const controller = useMemo(() => createProfilePhotoState(), [userId]);
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const [now, setNow] = useState(Date.now());
  useFocusEffect(useCallback(() => {
    controller.setAccount(userId); void controller.load(); return () => controller.setAccount(null);
  }, [controller, userId]));
  const cooling = now < state.retryAt;
  useEffect(() => {
    if (!cooling) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer);
  }, [cooling]);
  const initials = name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map(part => Array.from(part)[0]).join("").toUpperCase() || "S";
  return <View style={styles.root}>
    <View style={styles.circle}>
      {state.status === "loading" ? <ActivityIndicator color={Palette.forest} accessibilityLabel="Loading your profile photo" />
        : state.uri ? <Image source={{ uri: state.uri }} style={styles.photo} resizeMode="cover" accessibilityLabel="Your 2 by 2 profile photo" onError={controller.imageFailed} />
          : <Text style={styles.initials} accessibilityLabel={state.status === "missing" ? "No profile photo available" : "Profile photo unavailable"}>{initials}</Text>}
    </View>
    {state.status === "missing" && <Text style={styles.feedback}>No profile photo available</Text>}
    {state.error && <><Text style={styles.feedback} accessibilityLiveRegion="polite">{state.error}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel="Retry profile photo" disabled={cooling}
        accessibilityState={{ disabled: cooling }} onPress={() => { setNow(Date.now()); void controller.load(); }}
        style={({ pressed }) => [styles.retry, pressed && styles.pressed]}>
        <Text style={styles.retryText}>{cooling ? `Retry in ${Math.max(1, Math.ceil((state.retryAt - now) / 1000))}s` : "Retry photo"}</Text>
      </Pressable></>}
  </View>;
}
const styles = StyleSheet.create({
  root: { alignItems: "center", marginBottom: Spacing.md, gap: Spacing.sm, width: "100%" },
  circle: { width: 80, height: 80, borderRadius: 40, borderWidth: 2, borderColor: Palette.gold, overflow: "hidden", backgroundColor: Palette.card, alignItems: "center", justifyContent: "center" },
  photo: { width: "100%", height: "100%" }, initials: { color: Palette.forest, fontSize: Typography.fontSize.xl, fontWeight: "700" },
  feedback: { color: Colors.textOnDark, fontSize: Typography.fontSize.xs, textAlign: "center" },
  retry: { minHeight: 44, justifyContent: "center", paddingHorizontal: Spacing.base, borderColor: Palette.gold, borderWidth: 1, borderRadius: 8 },
  retryText: { color: Colors.textOnDark, fontSize: Typography.fontSize.sm }, pressed: { opacity: 0.65 },
});
