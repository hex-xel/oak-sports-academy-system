import "../polyfill";
import React from "react";
import { Stack } from "expo-router";
import { AuthProvider } from "../lib/auth-context";
import { NotificationBadgeProvider } from "../features/notifications/NotificationBadgeProvider";
import { Colors } from "../constants/theme";

/** Mounts the real auth lifecycle; each route gates content until storage/server confirmation. */
export default function RootLayout() {
  return (
    <AuthProvider>
      <NotificationBadgeProvider>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: Colors.background },
        }}
      >
        <Stack.Screen name="login" />
        <Stack.Screen name="forgot-password" />
        <Stack.Screen name="register" />
        <Stack.Screen name="index" options={{ animation: "none" }} />
        <Stack.Screen name="training" options={{ animation: "none" }} />
        <Stack.Screen name="notifications" options={{ animation: "none" }} />
        <Stack.Screen name="schedule" options={{ animation: "none" }} />
        <Stack.Screen name="profile/index" options={{ animation: "none" }} />
        <Stack.Screen name="profile/manage" />
        <Stack.Screen name="profile/attendance" />
        <Stack.Screen name="profile/payments" />
        <Stack.Screen name="profile/records" />
        <Stack.Screen name="profile/belts" />
      </Stack>
      </NotificationBadgeProvider>
    </AuthProvider>
  );
}
