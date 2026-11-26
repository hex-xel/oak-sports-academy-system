import { Redirect, useRouter } from "expo-router";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RegistrationColors, Spacing } from "../../constants/theme";
import { ProfileDetailHeader } from "../../features/profile/ProfileDetailHeader";
import { SessionGate } from "../../features/auth/SessionGate";
import { ModuleProgressCard } from "../../features/training/ModuleProgressCard";
import { useAuth } from "../../lib/auth-context";

/** Show the active Student's own module progress and assessment history. */
export default function TrainingRecords(): React.JSX.Element {
  const auth = useAuth();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  if (auth.status === "restoring" || auth.logoutPending || auth.logoutCleanupFailed) return <SessionGate />;
  if (auth.status !== "signedIn" || auth.user?.role !== "STUDENT" || auth.user.status !== "ACTIVE") {
    return <Redirect href="/login" />;
  }

  return (
    <View style={styles.page}>
      <ProfileDetailHeader title="Training Records" onBack={() => router.dismissTo("/profile")} />
      <ScrollView contentContainerStyle={[styles.content, {
        paddingLeft: insets.left + Spacing.screenPadding,
        paddingRight: insets.right + Spacing.screenPadding,
        paddingBottom: insets.bottom + Spacing.xl,
      }]}>
        <ModuleProgressCard key={auth.user.id} userId={auth.user.id} showEmpty />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: RegistrationColors.page },
  content: { padding: Spacing.screenPadding, gap: Spacing.md },
});
