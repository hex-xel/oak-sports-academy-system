"use client";
import { useEffect, useState } from "react";
import { clock24 } from "./schedule-client";

/**
 * Persistent-label12-hour hour/minute/AM-PM controls, independent of native time-picker locale.
 * @param props Label/id, canonical HH:mm value and controlled change callback; surrounding fieldset handles disabled state.
 * @returns Accessible explicit1–12 controls. No timezone conversion or implicit day rollover.
 */
export function TimeField({ label, id, value, onChange }: { label: string; id: string; value: string; onChange: (value: string) => void }): React.JSX.Element {
  const parts = (time: string) => ({ hour: time ? String(Number(time.slice(0, 2)) % 12 || 12) : "", minute: time ? time.slice(3) : "00", period: time && Number(time.slice(0, 2)) >= 12 ? "pm" : "am" });
  const [draft, setDraft] = useState(() => parts(value));
  useEffect(() => { setDraft(parts(value)); }, [value]);
  function change(key: "hour" | "minute" | "period", next: string) {
    const updated = { ...draft, [key]: next }; setDraft(updated); onChange(clock24(updated.hour, updated.minute, updated.period));
  }
  return <fieldset className="schedule-time"><legend>{label}</legend><div>
    <label htmlFor={`${id}-hour`}>Hour<select id={`${id}-hour`} required value={draft.hour} onChange={event => change("hour", event.target.value)}>
      <option value="">Hour</option>{Array.from({ length: 12 }, (_, index) => String(index + 1)).map(hour => <option key={hour} value={hour}>{hour}</option>)}</select></label>
    <label htmlFor={`${id}-minute`}>Minute<select id={`${id}-minute`} required value={draft.minute} onChange={event => change("minute", event.target.value)}>
      {Array.from({ length: 60 }, (_, index) => String(index).padStart(2, "0")).map(minute => <option key={minute} value={minute}>{minute}</option>)}</select></label>
    <label htmlFor={`${id}-period`}>AM/PM<select id={`${id}-period`} value={draft.period} onChange={event => change("period", event.target.value)}><option value="am">AM</option><option value="pm">PM</option></select></label>
  </div></fieldset>;
}
