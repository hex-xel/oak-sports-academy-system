import {describe,expect,it} from "vitest";
import {trialSlotNextWeek} from "../../../web/src/components/admin/trial-slot-policy.js";
describe("locked trial next-week interval",()=>{
 it("preserves Manila weekday/time, duration and exact recorded precision across month boundaries",()=>{
  expect(trialSlotNextWeek({startsAt:"2026-11-28T01:30:12.123Z",endsAt:"2026-11-28T03:00:12.123Z"})).toEqual({startsAt:"2026-12-05T01:30:12.123Z",endsAt:"2026-12-05T03:00:12.123Z"});
 });
 it("refuses malformed or reversed intervals",()=>{
  expect(()=>trialSlotNextWeek({startsAt:"bad",endsAt:"bad"})).toThrow();
  expect(()=>trialSlotNextWeek({startsAt:"2026-11-28T03:00:00Z",endsAt:"2026-11-28T01:00:00Z"})).toThrow();
 });
});
