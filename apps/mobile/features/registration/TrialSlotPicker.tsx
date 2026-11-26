import React, { useEffect, useState } from "react";
import { ActivityIndicator } from "react-native";
import type { RegistrationTrialSlot } from "@oak/shared";
import { registrationApi } from "../../lib/registration-api";
import { ApiClientError } from "../../lib/api";
import { RegistrationColors } from "../../constants/theme";
import { OutlineButton } from "../../components/OutlineButton";
import { SectionCard } from "./components/SectionCard";
import { SelectField } from "./components/SelectField";
import { InlineNotice } from "./components/InlineNotice";

const time = (value: string) => new Date(value).toLocaleString("en-PH", {
  timeZone: "Asia/Manila", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

/**
 * Show available assessment slots for the verified applicant.
 * @param props Current proof, selected snapshot, validation feedback and change callback.
 * @returns Branded loading, available, empty or retry controls. Reads slots without reserving a place.
 */
export function TrialSlotPicker({ token, selected, error, disabled, onChange }: {
  token: string | undefined; selected: RegistrationTrialSlot | null; error: string | undefined;
  disabled: boolean; onChange: (slot: RegistrationTrialSlot) => void;
}): React.JSX.Element {
  const [slots, setSlots] = useState<RegistrationTrialSlot[]>([]);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true); setFailure(null); setSlots([]);
    if (!token) {
      setLoading(false); setFailure("Verify your email before choosing a schedule.");
      return () => { active = false; };
    }
    void registrationApi.trialSlots(token).then(value => {
      if (active) setSlots(value);
    }).catch((cause: unknown) => {
      if (active) setFailure(cause instanceof ApiClientError && cause.code === "REGISTRATION_EXPIRED"
        ? "Verification expired. Return to Account Credentials to verify your email."
        : "Could not load trial schedules. Check your connection and try again.");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [token, retry]);
  const available = slots.filter(slot => slot.active && slot.remaining > 0 && Date.parse(slot.startsAt) > Date.now());
  const selectedIsCurrent = selected && available.some(slot => slot.id === selected.id && slot.version === selected.version);
  return <SectionCard title="Free Trial Schedule">
    {loading && <ActivityIndicator color={RegistrationColors.forest} accessibilityLabel="Loading trial schedules" />}
    {failure && <InlineNotice tone="error" message={failure} />}
    {!loading && !failure && available.length === 0 &&
      <InlineNotice tone="info" message="No trial schedules are available. Check again later or contact the academy." />}
    {!loading && !failure && available.length > 0 && <SelectField
      label="Assessment schedule" placeholder="Choose a date and time"
      value={selectedIsCurrent && selected ? selected.id : null} disabled={disabled}
      options={available.map(slot => ({ value: slot.id,
        label: `${time(slot.startsAt)} – ${new Date(slot.endsAt).toLocaleTimeString("en-PH", { timeZone: "Asia/Manila", hour: "numeric", minute: "2-digit" })} · ${slot.remaining} available` }))}
      onChange={id => { const slot = available.find(value => value.id === id); if (slot) onChange(slot); }}
      error={error || (selected && !selectedIsCurrent ? "Choose an available schedule again." : undefined)}
      hint="Manila time. The academy will confirm your selected schedule."
    />}
    {!loading && <OutlineButton label={failure ? "Retry schedules" : "Refresh schedules"}
      disabled={disabled || !token} onPress={() => setRetry(value => value + 1)} />}
    {error && available.length === 0 && <InlineNotice tone="error" message={error} />}
  </SectionCard>;
}
