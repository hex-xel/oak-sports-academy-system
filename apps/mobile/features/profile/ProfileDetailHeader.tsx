import { useState } from "react";
import { Ionicons } from "@expo/vector-icons";
import { StatusBar } from "expo-status-bar";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Colors, RegistrationColors as Palette, Spacing, Typography } from "../../constants/theme";

/** Render the Profile mockup's safe-area header and invoke the supplied back action. */
export function ProfileDetailHeader({ title, onBack, disabled = false }: {
  title: string;
  onBack: () => void;
  disabled?: boolean;
}): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const [focused, setFocused] = useState(false);
  return (
    <View style={[styles.header, {
      paddingTop: insets.top + Spacing.sm,
      paddingLeft: insets.left + Spacing.md,
      paddingRight: insets.right + Spacing.base,
    }]}>
      <StatusBar style="light" />
      <Pressable accessibilityRole="button" accessibilityLabel="Back to Profile"
        accessibilityState={{ disabled }} disabled={disabled} onPress={onBack}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        style={({ pressed }) => [styles.back, pressed && styles.pressed, focused && styles.focus, disabled && styles.disabled]}>
        <Ionicons name="arrow-back" size={22} color={Colors.textOnDark} accessible={false} />
      </Pressable>
      <Text style={styles.title} accessibilityRole="header">{title}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", gap: Spacing.md, backgroundColor: Palette.forest,
    paddingBottom: Spacing.sm, borderBottomLeftRadius: Spacing.base, borderBottomRightRadius: Spacing.base },
  back: { width: 48, height: 48, alignItems: "center", justifyContent: "center",
    borderRadius: 24, borderWidth: 2, borderColor: "transparent", backgroundColor: "rgba(255,255,255,0.16)" },
  title: { flex: 1, color: Colors.textOnDark, fontSize: 18, fontWeight: Typography.fontWeight.semibold },
  pressed: { backgroundColor: "rgba(255,255,255,0.28)" },
  focus: { borderColor: Palette.gold },
  disabled: { opacity: 0.5 },
});
