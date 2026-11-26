import { describe, expect, it } from "vitest";
import { hasUnreadNotifications, newestNotification, notificationTabUnread,parseSeenNotifications } from "../../../mobile/features/notifications/unread-state.js";

describe("Student notification viewed markers", () => {
  it("maps every recorded feed onto exactly its visible category tab",()=>{
    for(const [feed,tab] of [["Training","Training"],["Belt","Training"],["Checklist","Training"],["Payment","Payment"],
      ["Schedule","Schedule"],["Evaluation","Schedule"],["Attendance","Attendance"],["Assessment","Assessment"]] as const){
      const latest={[feed]:100},tabs=notificationTabUnread(latest,{});
      expect(Object.entries(tabs).filter(([,unread])=>unread).map(([name])=>name)).toEqual([tab]);
      expect(hasUnreadNotifications(latest,{})).toBe(true);
      expect(Object.values(notificationTabUnread(latest,latest)).some(Boolean)).toBe(false);
      expect(hasUnreadNotifications(latest,latest)).toBe(false);
    }
  });
  it("keeps grouped Training and Schedule dots until each independent displayed feed is viewed",()=>{
    const latest={Training:100,Belt:100,Checklist:100,Schedule:100,Evaluation:100};
    const partial={Training:100,Belt:100,Schedule:100};
    expect(notificationTabUnread(latest,partial)).toEqual({Training:true,Payment:false,Schedule:true,Attendance:false,Assessment:false});
    expect(notificationTabUnread(latest,{...partial,Checklist:100})).toMatchObject({Training:false,Schedule:true});
    expect(Object.values(notificationTabUnread(latest,latest)).some(Boolean)).toBe(false);
    expect(notificationTabUnread({...latest,Checklist:101},latest)).toMatchObject({Training:true,Schedule:false});
  });
  it("tracks Attendance independently and restores old device markers without inventing read status",()=>{
    const seen=parseSeenNotifications('{"Training":100,"Payment":100}');
    expect(notificationTabUnread({Attendance:100},seen)).toMatchObject({Training:false,Payment:false,Attendance:true});
    expect(parseSeenNotifications('{"Attendance":100,"Checklist":101}')).toEqual({Attendance:100,Checklist:101});
    expect(notificationTabUnread({Attendance:100},{Attendance:100})).toMatchObject({Attendance:false});
    expect(notificationTabUnread({},seen)).toEqual({Training:false,Payment:false,Schedule:false,Attendance:false,Assessment:false});
  });
  it("shows a dot for an unviewed category and clears only after all categories are viewed", () => {
    const latest = { Payment: 100, Training: 100, Schedule: 200, Assessment: 300 };
    expect(hasUnreadNotifications(latest, {})).toBe(true);
    expect(hasUnreadNotifications(latest, { Payment: 100, Training: 100, Schedule: 200 })).toBe(true);
    expect(hasUnreadNotifications(latest, latest)).toBe(false);
    expect(hasUnreadNotifications({ ...latest, Schedule: 201 }, latest)).toBe(true);
  });
  it("restores only valid bounded markers and never treats absent or failed feeds as new events", () => {
    expect(parseSeenNotifications(null)).toEqual({});
    expect(parseSeenNotifications("broken")).toEqual({});
    expect(parseSeenNotifications("null")).toEqual({});
    expect(parseSeenNotifications("[]")).toEqual({});
    expect(parseSeenNotifications(JSON.stringify({ Payment: 100, Schedule: -1, Assessment: "500", Training: 1.5, other: 900 }))).toEqual({ Payment: 100 });
    expect(hasUnreadNotifications({}, { Payment: 100 })).toBe(false);
    expect(parseSeenNotifications(" ".repeat(513))).toEqual({});
  });
  it("uses recorded event times across ordering and pagination rather than the viewing clock", () => {
    expect(newestNotification([])).toBe(0);
    const newest = "2026-11-19T12:00:00.000Z";
    expect(newestNotification([{ createdAt: "2026-11-18T12:00:00.000Z" }, { createdAt: newest }, { createdAt: "invalid" }])).toBe(Date.parse(newest));
    expect(hasUnreadNotifications({ Payment: Date.parse(newest) + 1 }, { Payment: Date.parse(newest) })).toBe(true);
  });
  it("does not acknowledge evaluation notices when only the Group schedule feed has loaded", () => {
    const latest={Schedule:200,Evaluation:300};
    expect(hasUnreadNotifications(latest,{Schedule:300})).toBe(true);
    expect(hasUnreadNotifications(latest,{Evaluation:300})).toBe(true);
    expect(hasUnreadNotifications(latest,{Schedule:200,Evaluation:300})).toBe(false);
    expect(parseSeenNotifications('{"Evaluation":300,"Schedule":200}')).toEqual(latest);
  });
  it("keeps the initial belt award unread independently of equal-time payment confirmations",()=>{
    const latest={Payment:300,Training:300,Belt:300};
    expect(hasUnreadNotifications(latest,{Payment:300,Training:300})).toBe(true);
    expect(hasUnreadNotifications(latest,{...latest})).toBe(false);
    expect(hasUnreadNotifications({...latest,Belt:301},latest)).toBe(true);
    expect(parseSeenNotifications('{"Belt":300,"Payment":300,"Training":300}')).toEqual(latest);
    expect(parseSeenNotifications('{"Belt":"300"}')).toEqual({});
  });
});
