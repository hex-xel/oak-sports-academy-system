import { useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { TextField } from "../components/TextField";
import { PrimaryButton } from "../components/PrimaryButton";
import { OutlineButton } from "../components/OutlineButton";
import { Colors, RegistrationColors, Spacing, Typography } from "../constants/theme";
import { OtpInput } from "../features/registration/components/OtpInput";
import { PasswordChecklist } from "../features/registration/components/PasswordChecklist";
import { meetsPasswordPolicy, normalizeEmail } from "../features/registration/validation";
import { api, ApiClientError } from "../lib/api";
import { loginEmailError } from "../features/auth/login-validation";

type Step = "email" | "code" | "password" | "success";
const titles: Record<Step, string> = {
  email: "Forgot Password",
  code: "Enter the 6-digit code",
  password: "New Credentials",
  success: "Password Updated",
};

/** Student recovery screens based on login.png. Secrets remain in screen memory. */
export default function ForgotPassword() {
  const router = useRouter();
  const [step, setStep] = useState<Step>("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [proof, setProof] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [passwordError, setPasswordError] = useState("");
  const [notice, setNotice] = useState("");
  const [resendAt, setResendAt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const pending = useRef(false);
  const remaining = Math.max(0, Math.ceil((resendAt - now) / 1000));
  const normalizedEmail = normalizeEmail(email);
  const validPassword = meetsPasswordPolicy(password);

  useEffect(() => {
    if (step !== "code") return;
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [step]);

  async function run(action: "request" | "verify" | "finish") {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setPasswordError("");
    setNotice("");
    try {
      if (action === "request") {
        const emailError = loginEmailError(email);
        if (emailError) {
          setError(emailError);
          return;
        }
        await api.request("/auth/recovery/request", "POST", { email: normalizedEmail }, false);
        const stamp = Date.now();
        setNow(stamp);
        setResendAt(stamp + 30_000);
        setCode("");
        if (step === "code") setNotice("If the account is eligible, use the newest code sent to your email.");
        setStep("code");
      } else if (action === "verify") {
        const result = await api.request("/auth/recovery/verify", "POST", { email: normalizedEmail, code }, false);
        if (!result || typeof result !== "object" || !("proof" in result) ||
            typeof result.proof !== "string" || !/^[0-9a-f]{64}$/.test(result.proof)) {
          throw new ApiClientError("API_CONFIGURATION");
        }
        setProof(result.proof);
        setCode("");
        setStep("password");
      } else {
        await api.request("/auth/recovery/finish", "POST", {
          email: normalizedEmail, proof, password, confirmPassword: confirmation,
        }, false);
        setCode("");
        setProof("");
        setPassword("");
        setConfirmation("");
        setStep("success");
      }
    } catch (failure) {
      const kind = failure instanceof ApiClientError ? failure.code : "";
      if (kind === "RATE_LIMITED") {
        setError("Too many attempts. Wait before trying again.");
      } else if (kind === "PASSWORD_UNCHANGED" && action === "finish") {
        setPasswordError("Your new password must be different from your current password.");
      } else if (kind === "VALIDATION_ERROR" && action === "verify") {
        setError("The code is incorrect or has expired. Check your email or request a new code.");
      } else if (kind === "VALIDATION_ERROR" && action === "finish") {
        setError("Your reset has expired or was already used. Request a new code.");
      } else if (kind === "NETWORK_ERROR" || kind === "TIMEOUT") {
        setError("Unable to continue. Check your connection and try again.");
      } else {
        setError("Password recovery is temporarily unavailable. Please try again.");
      }
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function changeEmail() {
    setCode("");
    setProof("");
    setPassword("");
    setConfirmation("");
    setError("");
    setPasswordError("");
    setNotice("");
    setStep("email");
  }

  return <SafeAreaView style={styles.page}>
    <KeyboardAvoidingView style={styles.page} behavior={Platform.OS === "ios" ? "padding" : "height"}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={[styles.icon, step === "success" && styles.successIcon]}>
          <Ionicons name={step === "success" ? "checkmark" : "lock-open-outline"} size={30}
            color={step === "success" ? RegistrationColors.gold : Colors.textOnDark} accessible={false} />
        </View>
        <Text accessibilityRole="header" style={styles.title}>{titles[step]}</Text>
        <Text style={styles.description}>
          {step === "email" ? "Enter your account email to reset your password."
            : step === "password" ? "Your identity has been verified. Set your new password."
            : step === "success" ? "Your password has been updated."
            : `If the account is eligible, a password reset code will be sent to ${normalizedEmail}.`}
        </Text>

        {step === "email" && <>
          <TextField label="Email" placeholder="Enter your email address" keyboardType="email-address"
            autoComplete="email" value={email} maxLength={254} disabled={busy}
            onChangeText={value => { setEmail(value); setError(""); }} error={error} />
          <PrimaryButton label="Next" disabled={!normalizedEmail || busy} loading={busy} onPress={() => void run("request")} />
        </>}

        {step === "code" && <>
          <OtpInput value={code} onChange={value => { setCode(value); setError(""); }} disabled={busy}
            invalid={!!error && error.startsWith("The code")} />
          {!!notice && <Text style={styles.notice} accessibilityLiveRegion="polite">{notice}</Text>}
          <OutlineButton label={remaining ? `Resend available in 00:${String(remaining).padStart(2, "0")}` : "Resend OTP"}
            disabled={busy || remaining > 0} onPress={() => void run("request")} />
          <PrimaryButton label="Verify Code" variant="gold"
            disabled={busy || code.length !== 6} loading={busy}
            onPress={() => void run("verify")} />
          <OutlineButton label="Change Email" disabled={busy} onPress={changeEmail} />
          <Text style={styles.description}>For your protection, never share this code with academy staff or anyone else.</Text>
        </>}

        {step === "password" && <>
          <TextField label="New Password" placeholder="Enter new password" isPassword value={password}
            maxLength={128} disabled={busy} autoComplete="new-password"
            onChangeText={value => { setPassword(value); setPasswordError(""); }}
            error={passwordError || (password && !validPassword ? "Password does not meet all requirements." : "")} />
          <PasswordChecklist password={password} showUnmet={!!password && !validPassword} />
          <TextField label="Confirm Password" placeholder="Re-enter new password" isPassword value={confirmation}
            maxLength={128} disabled={busy} autoComplete="new-password" onChangeText={setConfirmation}
            error={confirmation && confirmation !== password ? "Passwords do not match." : ""}
            helperText={confirmation && confirmation === password ? "Passwords match" : ""} />
          <PrimaryButton label="Reset Password" disabled={busy || !!passwordError || !validPassword || password !== confirmation}
            loading={busy} onPress={() => void run("finish")} />
          {!!error && <OutlineButton label="Request a new code" disabled={busy} onPress={changeEmail} />}
        </>}

        {!!error && step !== "email" && <Text style={styles.error} accessibilityRole="alert" accessibilityLiveRegion="polite">{error}</Text>}
        {step === "success" ? <PrimaryButton label="Login" variant="forest" onPress={() => router.replace("/login")} />
          : <OutlineButton label="Back to Login" disabled={busy}
            onPress={() => router.dismissTo("/login")} />}
      </ScrollView>
    </KeyboardAvoidingView>
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: RegistrationColors.page },
  content: { flexGrow: 1, justifyContent: "center", gap: Spacing.md, padding: Spacing.screenPadding },
  icon: { alignSelf: "center", alignItems: "center", justifyContent: "center", width: 64, height: 64,
    borderRadius: 32, backgroundColor: RegistrationColors.navy, marginBottom: Spacing.md },
  successIcon: { backgroundColor: RegistrationColors.forest },
  title: { color: RegistrationColors.navy, fontSize: Typography.fontSize.xl, fontWeight: "700", textAlign: "center" },
  description: { color: Colors.textSecondary, textAlign: "center" },
  notice: { color: RegistrationColors.forest, backgroundColor: RegistrationColors.infoSurface, padding: Spacing.md },
  error: { color: Colors.error, backgroundColor: Colors.errorBackground, padding: Spacing.md },
});
