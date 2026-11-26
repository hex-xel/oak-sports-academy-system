import React from "react";
import { Ionicons } from "@expo/vector-icons";
import { Redirect, useRouter } from "expo-router";
import { ActivityIndicator, Image, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { OutlineButton } from "../../components/OutlineButton";
import { BorderRadius, Colors, RegistrationColors as Palette, Spacing, Typography } from "../../constants/theme";
import { SessionGate } from "../../features/auth/SessionGate";
import { ProfileDetailHeader } from "../../features/profile/ProfileDetailHeader";
import {useBeltRecord} from "../../features/profile/useBeltRecord";
import { useAuth } from "../../lib/auth-context";

const beltCollection = ["White", "Yellow", "Orange", "Green", "Purple", "Blue", "Brown", "Red", "Black"] as const;
const tileArtwork = {
  white: require("../../assets/images/belt-tile-white.png"),
  yellow: require("../../assets/images/belt-tile-yellow.png"),
  locked: require("../../assets/images/belt-tile-locked.png"),
};

/** Gate the belt page and remount its private data when the Student changes. */
export default function BeltsRoute(): React.JSX.Element {
  const auth = useAuth();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || auth.user?.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href="/login" />;
  }
  return <StudentBelts key={auth.user.id} userId={auth.user.id} />;
}

function StudentBelts({ userId }: { userId: string }): React.JSX.Element {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const state=useBeltRecord(userId);
  const [now,setNow]=React.useState(Date.now());
  const seconds=Math.max(0,Math.ceil((state.retryAt-now)/1000));
  React.useEffect(()=>{setNow(Date.now());if(!state.retryAt) return undefined;
    const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[state.retryAt]);
  const loaded=!!state.record,promotedAt=state.record?.promotion?.promotedAt??null,awardedAt=state.record?.initialWhiteBelt?.awardedAt??null;
  const currentBelt=state.record?.currentBelt??null;
  return (
    <View style={styles.page}>
      <ProfileDetailHeader title="Belts" onBack={() => router.dismissTo("/profile")} />
      <ScrollView contentContainerStyle={[styles.content, {
        paddingLeft: insets.left + Spacing.screenPadding,
        paddingRight: insets.right + Spacing.screenPadding,
        paddingBottom: insets.bottom + Spacing.xl,
      }]}>
        {(state.busy || (!loaded && !state.error)) && <View style={styles.card} accessibilityLiveRegion="polite" accessibilityState={{ busy: true }}>
          <ActivityIndicator color={Palette.forest} />
          <Text style={styles.body}>Loading your belt record...</Text>
        </View>}
        {state.error && <View style={styles.card} accessibilityLiveRegion="polite">
          <Text style={styles.body}>{state.error}</Text>
          {loaded && <Text style={styles.body}>Showing your last loaded belt record.</Text>}
          <OutlineButton label={seconds ? `Retry in ${seconds}s` : "Retry"} disabled={state.busy || seconds>0} onPress={() => {void state.load();}} />
        </View>}
        {loaded && <View style={styles.hero}>
          <Text style={styles.eyebrow}>CURRENT BELT</Text>
          <Text style={styles.title}>{currentBelt??"Belt not yet recorded"}</Text>
          {currentBelt
            ? <Image source={currentBelt==="Yellow Belt" ? require("../../assets/images/yellow-belt.png") : require("../../assets/images/white-belt.png")} style={styles.beltArtwork} resizeMode="contain" accessible={false} />
            : <Image source={require("../../assets/images/logo.png")} style={styles.crest} resizeMode="contain" accessible={false} />}
        </View>}
        {loaded && <View style={styles.collectionSection}>
          <View style={styles.collectionHeader}>
            <Text style={styles.heading} accessibilityRole="header">Belt collection</Text>
            <Text style={styles.muted}>{promotedAt ? 2 : awardedAt ? 1 : 0} of {beltCollection.length} unlocked</Text>
          </View>
          <View style={styles.collection}>
            {beltCollection.map(rank => {
              const current = currentBelt===`${rank} Belt`;
              const previous = promotedAt !== null && rank === "White";
              const unlocked = current || previous;
              return (
                <View key={rank} style={[styles.beltTile, unlocked ? styles.unlockedTile : styles.lockedTile]}>
                  <View style={[styles.artworkPanel, current && rank==="Yellow" ? styles.yellowPanel : unlocked ? styles.whitePanel : styles.lockedPanel]}>
                    <Image source={unlocked ? rank==="Yellow" ? tileArtwork.yellow : tileArtwork.white : tileArtwork.locked}
                      resizeMode="contain" accessible={false} style={styles.tileArtwork} />
                    {!previous && <View style={[styles.tileBadge, current && styles.currentBadge]}>
                      <Ionicons name={current ? "checkmark" : "lock-closed"} size={12}
                        color={current ? Colors.textOnDark : Colors.textSecondary} accessible={false} />
                    </View>}
                  </View>
                  <Text style={styles.heading}>{rank} Belt</Text>
                  <View style={styles.tileStatus}>
                    <Ionicons name={unlocked ? "checkmark" : "lock-closed"} size={12}
                      color={unlocked ? Palette.forest : Colors.textSecondary} accessible={false} />
                    <Text style={unlocked ? styles.unlockedText : styles.muted}>
                      {current ? "Current belt" : previous ? "Unlocked" : "Locked"}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        </View>}
        {loaded && <View style={styles.card}>
          <Text style={styles.heading} accessibilityRole="header">Promotion history</Text>
          {promotedAt ? <>
            <Text style={styles.heading}>Promoted to Yellow Belt</Text>
            <Text style={styles.body}>{new Date(promotedAt).toLocaleDateString("en-PH", {
              timeZone: "Asia/Manila", year: "numeric", month: "long", day: "numeric",
            })} (Manila)</Text>
          </> : !awardedAt && <Text style={styles.body}>No promotions recorded yet.</Text>}
          {awardedAt && <>
            <Text style={styles.heading}>Joined as White Belt</Text>
            <Text style={styles.body}>{new Date(awardedAt).toLocaleDateString("en-PH",{timeZone:"Asia/Manila",year:"numeric",month:"long",day:"numeric"})} (Manila)</Text>
          </>}
        </View>}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: Palette.page },
  content: { paddingTop: Spacing.screenPadding, gap: Spacing.md },
  hero: { backgroundColor: Palette.forest, borderRadius: BorderRadius.card, alignItems: "center",
    padding: Spacing.lg, gap: Spacing.sm },
  beltArtwork: { width: "100%", maxWidth: 252, aspectRatio: 252 / 208 },
  collectionSection: { gap: Spacing.sm },
  collectionHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", flexWrap: "wrap", gap: Spacing.xs },
  collection: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: Spacing.sm },
  beltTile: { width: "48%", borderWidth: 1, borderRadius: BorderRadius.card, padding: Spacing.sm, gap: Spacing.xs },
  unlockedTile: { borderColor: Palette.forest, backgroundColor: Palette.card },
  lockedTile: { borderColor: Palette.divider, borderStyle: "dashed" },
  artworkPanel: { borderRadius: BorderRadius.card, alignItems: "center", justifyContent: "center", minHeight: 68 },
  yellowPanel: { backgroundColor: "#FFF2D2" },
  whitePanel: { backgroundColor: "#F3F2E9" },
  lockedPanel: { backgroundColor: "#EAEEEB" },
  tileArtwork: { width: "72%", height: 48 },
  tileBadge: { position: "absolute", right: Spacing.xs, top: Spacing.xs, backgroundColor: Palette.divider,
    borderRadius: 12, width: 20, height: 20, alignItems: "center", justifyContent: "center" },
  currentBadge: { backgroundColor: Palette.forest },
  tileStatus: { flexDirection: "row", alignItems: "center", gap: Spacing.xs },
  muted: { flexShrink: 1, color: Colors.textSecondary, fontSize: Typography.fontSize.xs },
  unlockedText: { flexShrink: 1, color: Palette.forest, fontSize: Typography.fontSize.xs },
  crest: { width: 100, height: 112 },
  eyebrow: { color: Palette.gold, fontSize: Typography.fontSize.xs, fontWeight: Typography.fontWeight.semibold },
  title: { color: Colors.textOnDark, fontSize: Typography.fontSize.xl, fontWeight: Typography.fontWeight.bold, textAlign: "center" },
  card: { backgroundColor: Palette.card, borderColor: Palette.divider, borderWidth: 1,
    borderRadius: BorderRadius.card, padding: Spacing.lg, gap: Spacing.sm },
  heading: { color: Palette.navy, fontSize: Typography.fontSize.base, fontWeight: Typography.fontWeight.semibold },
  body: { color: Palette.navy, fontSize: Typography.fontSize.sm },
});
