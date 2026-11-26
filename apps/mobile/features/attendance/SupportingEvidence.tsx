import React, { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Image, Text, View } from "react-native";
import { api, ApiClientError } from "../../lib/api";
import { OutlineButton } from "../../components/OutlineButton";
import { RegistrationColors as Palette, Spacing, Typography } from "../../constants/theme";

/**
 * Preview a recorded own supporting image through the authenticated, server-authorized endpoint.
 * @param props Account identity and safe evidence metadata from the selected own reason version.
 * @returns Explicit view/hide, loading, safe error/retry and an in-memory image; never stores a file or URL.
 * @remarks Unmount/hide invalidates late replies and aborts any local reader; no token is passed to Image.
 */
export function SupportingEvidence({ userId, evidence }: { userId: string; evidence: { id: string; mimeType: "image/png" | "image/jpeg"; byteSize: number } }): React.JSX.Element {
  const [uri, setUri] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null); const [retryAt, setRetryAt] = useState(0); const [now, setNow] = useState(Date.now());
  const generation = useRef(0); const pending = useRef(false); const reader = useRef<FileReader | null>(null);
  useEffect(() => {
    ++generation.current; pending.current = false; setUri(null); setError(null); setBusy(false); setRetryAt(0);
    return () => { ++generation.current; reader.current?.abort(); reader.current = null; pending.current = false; };
  }, [userId, evidence.id]);
  const cooling = now < retryAt;
  useEffect(() => {
    if (!cooling) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer);
  }, [cooling]);
  async function view() {
    if (pending.current || Date.now() < retryAt) return;
    const current = ++generation.current; pending.current = true; setBusy(true); setError(null); setUri(null);
    try {
      const image = await api.attendanceEvidence(evidence.id);
      if (current !== generation.current) return;
      if (image.type !== evidence.mimeType || image.size !== evidence.byteSize) throw new ApiClientError("INVALID_RESPONSE");
      const data = await new Promise<string>((resolve, reject) => {
        const file = new FileReader(); reader.current = file;
        const timer = setTimeout(() => { file.abort(); reject(new ApiClientError("TIMEOUT")); }, 10_000);
        file.onload = () => { clearTimeout(timer); typeof file.result === "string" ? resolve(file.result) : reject(new ApiClientError("INVALID_RESPONSE")); };
        file.onerror = file.onabort = () => { clearTimeout(timer); reject(new ApiClientError("INVALID_RESPONSE")); };
        file.readAsDataURL(image);
      });
      if (current === generation.current) setUri(data);
    } catch (failure) {
      if (current !== generation.current) return;
      if (failure instanceof ApiClientError && failure.status === 429) {
        const wait = failure.retryAfter && /^\d{1,6}$/.test(failure.retryAfter) ? Number(failure.retryAfter) : 60;
        setRetryAt(Date.now() + Math.max(1, wait) * 1000); setNow(Date.now());
      }
      setError(failure instanceof ApiClientError && failure.status === 401 ? "Your session has ended. Please sign in again."
        : failure instanceof ApiClientError && [403, 404, 409].includes(failure.status) ? "This supporting image is no longer available for this account."
        : "Could not load the supporting image. Check your connection and retry.");
    } finally {
      if (current === generation.current) { pending.current = false; setBusy(false); reader.current = null; }
    }
  }
  return <View style={{ gap: Spacing.sm }}>
    <Text style={{ color: Palette.navy, fontSize: Typography.fontSize.sm }}>Private supporting image attached</Text>
    {busy && <ActivityIndicator color={Palette.forest} accessibilityLabel="Loading supporting image" />}
    {error && <Text accessibilityLiveRegion="polite" style={{ color: Palette.error }}>{error}</Text>}
    {uri && <Image source={{ uri }} resizeMode="contain" style={{ width: "100%", height: 280, backgroundColor: Palette.page, borderRadius: 8 }}
      accessible accessibilityLabel="Your submitted supporting evidence"
      onError={() => { setUri(null); setError("The supporting image could not be displayed. Retry loading it."); }} />}
    <OutlineButton label={busy ? "Loading supporting image…" : cooling ? `Retry in ${Math.ceil((retryAt - now) / 1000)}s` : uri ? "Hide supporting image" : error ? "Retry supporting image" : "View supporting image"}
      disabled={busy || cooling} onPress={() => { if (uri) { ++generation.current; setUri(null); } else void view(); }} />
  </View>;
}
