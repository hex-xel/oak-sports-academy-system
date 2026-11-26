/** Derive the sole permitted move for a submitted trial slot: same Manila time seven days later.
 * @param slot Current recorded start/end. @returns Exact UTC instants preserving duration and sub-minute precision.
 * @throws TypeError on invalid input. Pure; server independently enforces the interval and conflict checks.
 */
export function trialSlotNextWeek(slot:{startsAt:string;endsAt:string}):{startsAt:string;endsAt:string}{
 const start=Date.parse(slot.startsAt),end=Date.parse(slot.endsAt);
 if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)throw new TypeError("Invalid trial interval");
 return {startsAt:new Date(start+7*86400000).toISOString(),endsAt:new Date(end+7*86400000).toISOString()};
}
