import React, { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { UploadTile } from "../registration/components/UploadTile";
import { pickRegistrationImage } from "../registration/image-picker";
import { PrimaryButton } from "../../components/PrimaryButton";
import { OutlineButton } from "../../components/OutlineButton";
import { createOperationId } from "../../lib/operation-id";
import { ApiClientError } from "../../lib/api";
import { RegistrationImageError, type RegistrationImage } from "../../lib/registration-image";
import { uploadPaymentReceipt } from "../../lib/payment-receipts";
import { Colors, Spacing } from "../../constants/theme";

/**
 * Required local-selection/private-upload states using the approved document tile.
 * @param props Own checkout, external payment lock and Ready/busy callbacks; parent keys by checkout/account.
 * @returns Accessible image selection/upload feedback. Unknown outcomes retain original image/operation.
 */
export function PaymentReceiptUpload({ checkoutId, locked, onReady, onBusy }: {
  checkoutId: string; locked: boolean; onReady: (id: string | null) => void; onBusy: (busy: boolean) => void;
}) {
  const [image, setImage] = useState<RegistrationImage | null>(null); const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false); const [unknown, setUnknown] = useState(false); const [error, setError] = useState("");
  const [retryAt, setRetryAt] = useState(0); const [, tick] = useState(0);
  const seconds = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
  const operation = useRef(""); const active = useRef(true); const working = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { if (retryAt <= Date.now()) return; const timer = setInterval(() => { tick(value => value + 1); if (Date.now() >= retryAt) clearInterval(timer); }, 1000); return () => clearInterval(timer); }, [retryAt]);
  async function pick() {
    if (locked || working.current || unknown || seconds > 0) return; working.current = true; setBusy(true); onBusy(true);
    try {
      const selected = await pickRegistrationImage(); if (!active.current || !selected) return;
      setImage(selected); operation.current = createOperationId(); setReady(false); onReady(null); setError("");
    } catch { if (active.current) setError("Choose a readable JPG or PNG between 5 KiB and 5 MiB, at least 400 × 400 pixels."); }
    finally { working.current = false; if (active.current) { setBusy(false); onBusy(false); } }
  }
  async function upload() {
    if (locked || working.current || !image || ready || seconds > 0) return; working.current = true; setBusy(true); onBusy(true); setError("");
    try {
      const id = await uploadPaymentReceipt(checkoutId, operation.current, image); if (!active.current) return;
      setReady(true); setUnknown(false); onReady(id);
    } catch (failure) {
      if (!active.current) return;
      if (failure instanceof ApiClientError && failure.status === 429) setRetryAt(Date.now() + (failure.retryAfter && /^\d{1,6}$/.test(failure.retryAfter) ? Math.max(1, Number(failure.retryAfter)) : 60) * 1000);
      const uncertain = !(failure instanceof RegistrationImageError) && (!(failure instanceof ApiClientError) || failure.status === 0 || failure.status >= 500 || unknown);
      setUnknown(uncertain);
      setError(uncertain ? "Upload result is not confirmed. Retry the original upload. If it still cannot be confirmed, contact the academy; do not submit another payment."
        : failure instanceof ApiClientError && failure.status === 429 ? "Too many requests. Wait before retrying the original upload."
        : "Receipt could not be uploaded. Check the image and your connection, then retry.");
    } finally { working.current = false; if (active.current) { setBusy(false); onBusy(false); } }
  }
  return <View style={{ marginTop: Spacing.base }}>
    <Text style={{ fontWeight: "600", color: Colors.textPrimary, marginBottom: Spacing.sm }}>Payment receipt image (required)</Text>
    <UploadTile title={ready ? "Change receipt image" : image ? "Change selected receipt" : "Select receipt image"}
      description={ready ? "Uploaded securely. Only you and authorized academy staff can view this image."
        : image ? "Selected locally. Upload this image before submitting payment." : "JPG or PNG · 5 KiB–5 MiB · at least 400 × 400 pixels"}
      selectedUri={image?.uri} disabled={locked || busy || unknown || seconds > 0} onPress={() => { void pick(); }} error={error} />
    {busy && <Text accessibilityLiveRegion="polite">Processing receipt…</Text>}
    {seconds > 0 && <Text accessibilityLiveRegion="polite">{`Retry available in ${seconds} seconds.`}</Text>}
    <View style={{ gap: Spacing.md, marginTop: Spacing.sm }}>
    {image && !ready && <PrimaryButton label={seconds > 0 ? `Retry in ${seconds}s` : unknown ? "Retry original receipt upload" : "Upload receipt"} variant="forest" loading={busy}
      disabled={locked || busy || seconds > 0} onPress={() => { void upload(); }} />}
    {image && !unknown && <OutlineButton label="Remove selected receipt" disabled={locked || busy} onPress={() => { setImage(null); setReady(false); onReady(null); setError(""); }} />}
    </View>
  </View>;
}
