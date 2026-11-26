import React, { useEffect, useRef, useState } from "react";
import { Image, Modal, Text, View } from "react-native";
import { OutlineButton } from "../../components/OutlineButton";
import { viewPaymentReceipt } from "../../lib/payment-receipts";
import { Colors, Spacing } from "../../constants/theme";

/** Own-account private image view; clears URL at expiry/unmount and re-authorizes every explicit reopen. */
export function PaymentReceiptViewer({ paymentId }: { paymentId: string }) {
  const [url, setUrl] = useState<string | null>(null); const [open, setOpen] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState("");
  const active = useRef(true); const timer = useRef<ReturnType<typeof setTimeout> | null>(null); const working = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; if (timer.current) clearTimeout(timer.current); }; }, []);
  async function show() {
    if (working.current) return; working.current = true; setBusy(true); setError("");
    try {
      const value = await viewPaymentReceipt(paymentId); if (!active.current) return;
      if (!value) { setError("No receipt image is recorded for this historical payment."); return; }
      setUrl(value.url); setOpen(true); if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => { if (active.current) { setUrl(null); setError("Receipt view expired. Close and select View receipt image to reopen."); } }, Math.max(0, Date.parse(value.expiresAt) - Date.now()));
    } catch { if (active.current) setError("Could not load receipt image. Check your connection and retry."); }
    finally { working.current = false; if (active.current) setBusy(false); }
  }
  return <View><OutlineButton label={busy ? "Loading receipt…" : "View receipt image"} disabled={busy} onPress={() => { void show(); }} />
    {!!error && !open && <Text accessibilityLiveRegion="polite">{error}</Text>}
    <Modal visible={open} animationType="fade" onRequestClose={() => { setOpen(false); setUrl(null); }}>
      <View style={{ flex: 1, backgroundColor: Colors.cardBackground, padding: Spacing.lg, paddingTop: Spacing.xxl }} accessibilityViewIsModal>
        <Text accessibilityRole="header" style={{ fontWeight: "700", color: Colors.textPrimary }}>Private payment receipt</Text>
        {url ? <Image source={{ uri: url }} style={{ flex: 1, width: "100%" }} resizeMode="contain" accessibilityLabel="Your submitted payment receipt"
          onError={() => { setUrl(null); setError("Image could not load. Close and retry the private view."); }} /> : <Text accessibilityLiveRegion="polite">{error}</Text>}
        <OutlineButton label="Close receipt" onPress={() => { setOpen(false); setUrl(null); }} />
      </View>
    </Modal>
  </View>;
}
