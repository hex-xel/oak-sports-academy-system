import { describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("expo-secure-store", () => ({}));
import { parseAttendanceNotifications } from "../../../mobile/lib/attendance-notifications-api.js";
import { createAttendanceNotificationState } from "../../../mobile/features/notifications/attendance-notification-state.js";

const alice = "00000000-0000-4000-8000-000000000001";
const bob = "00000000-0000-4000-8000-000000000002";
const item = { id: "00000000-0000-4000-8000-000000000003", requestId: alice, attendanceId: bob,
  createdAt: "2026-11-20T01:00:00.000Z", startsAt: "2026-11-19T01:00:00.000Z", trainingKind: "module-1-group",
  program: null, decision: "Reject", reason: "Please attach supporting evidence.", historical: false };
const page = { studentId: alice, retrievedAt: "2026-11-20T02:00:00.000Z", items: [item], nextCursor: null };

describe("own attendance decision notifications", () => {
  it("accepts Module 2 decisions with no Experienced program",()=>{
    const module2={...item,trainingKind:"module-2-group"};
    expect(parseAttendanceNotifications({...page,items:[module2]},alice).items[0]).toEqual(module2);
    expect(()=>parseAttendanceNotifications({...page,items:[{...module2,program:"mixed"}]},alice)).toThrow();
  });
  it("accepts private decision history with an Experienced program and rejects a missing program",()=>{
    const elite={...item,trainingKind:"experienced-elite",program:"mixed"};
    expect(parseAttendanceNotifications({...page,items:[elite]},alice).items[0]).toEqual(elite);
    expect(()=>parseAttendanceNotifications({...page,items:[{...elite,program:null}]},alice)).toThrow();
  });
  it("accepts both recorded outcomes and rejects foreign owners, duplicates and malformed outcomes", () => {
    expect(parseAttendanceNotifications(page, alice).items[0]?.decision).toBe("Reject");
    expect(parseAttendanceNotifications({ ...page, items: [{ ...item, decision: "ApproveMedical" }] }, alice).items[0]?.decision).toBe("ApproveMedical");
    expect(() => parseAttendanceNotifications(page, bob)).toThrow();
    expect(() => parseAttendanceNotifications({ ...page, items: [item, item] }, alice)).toThrow();
    expect(() => parseAttendanceNotifications({ ...page, items: [{ ...item, decision: "Pending" }] }, alice)).toThrow();
    expect(() => parseAttendanceNotifications({ ...page, nextCursor: alice }, alice)).toThrow();
  });
  it("discards another account's late reply and clears state on sign-out", async () => {
    let resolve!: (value: unknown) => void;
    const controller = createAttendanceNotificationState(() => new Promise(done => { resolve = done; }));
    controller.setAccount(alice); const pending = controller.load(); await Promise.resolve();
    controller.setAccount(bob); resolve(page); await pending;
    expect(controller.getSnapshot().page).toBeNull();
    controller.setAccount(null); expect(controller.getSnapshot().page).toBeNull();
  });
  it("allows retry after a synchronous transport failure", async () => {
    const load = vi.fn().mockImplementationOnce(() => { throw new Error("offline"); }).mockResolvedValue(page);
    const controller = createAttendanceNotificationState(load); controller.setAccount(alice);
    await controller.load(); expect(controller.getSnapshot().error).toBeTruthy();
    await controller.load(true); expect(controller.getSnapshot().page?.items).toHaveLength(1);
  });
});
