/**
 * @file apps/mobile/app/register.tsx
 * Route entry for the six-step student registration UI.
 *
 * The wizard uses separate registration proof and real ordered submission. Returning
 * to login replaces the route so a volatile profile cannot be reached through Back.
 */

import React from "react";
import { useRouter } from "expo-router";
import { RegistrationWizard } from "../features/registration/RegistrationWizard";

/**
 * Renders the registration wizard at `/register`.
 *
 * @returns The wizard with navigation back to the login screen.
 */
export default function RegisterScreen() {
  const router = useRouter();
  return <RegistrationWizard onExitToLogin={() => router.replace("/login")} />;
}
