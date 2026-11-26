import { afterEach, describe, expect, it, vi } from "vitest";
import { checkAssessmentConflicts } from "../../../web/src/components/admin/schedule/assessment-conflicts.js";
import { scheduleRequest } from "../../../web/src/components/admin/schedule/schedule-client.js";

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const start = "2026-11-25T02:00:00.000Z";
const end = "2026-11-25T03:00:00.000Z";

describe("assessment overlap feedback", () => {
  it("blocks next-week trial moves for either assessment or training collisions",async()=>{
    for(const conflict of [{assessment:true,training:false},{assessment:false,training:true}]){
      vi.stubGlobal("fetch",vi.fn().mockResolvedValue(new Response(JSON.stringify(conflict))));
      await expect(checkAssessmentConflicts(start,end,"trial-move")).rejects.toThrow("overlaps");
    }
  });
  it("checks the full interval and blocks overlapping class proposals", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ assessment: true, training: false })));
    vi.stubGlobal("fetch", fetcher);
    await expect(checkAssessmentConflicts(start, end, "training")).rejects.toThrow("overlaps");
    expect(fetcher.mock.calls[0]?.[0]).toContain(new URLSearchParams({ startsAt: start, endsAt: end }).toString());
  });
  it("checks training for an assessment proposal and reports preview failures safely", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ assessment: false, training: true }))));
    await expect(checkAssessmentConflicts(start, end, "assessment")).rejects.toThrow("overlaps");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 503 })));
    await expect(checkAssessmentConflicts(start, end, "assessment")).rejects.toThrow("Could not check");
  });
  it("allows an interval without the opposite type of booking", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify({ assessment: false, training: false }))));
    await expect(checkAssessmentConflicts(start, end, "training")).resolves.toBeUndefined();
    await expect(checkAssessmentConflicts(start, end, "assessment")).resolves.toBeUndefined();
  });
  it("retains the specific conflict reason when a concurrent booking wins after preview", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: "SCHEDULE_ASSESSMENT_CONFLICT" }), { status: 409 })));
    await expect(scheduleRequest("sessions", "POST", {})).rejects.toMatchObject({ code: "SCHEDULE_ASSESSMENT_CONFLICT", message: "This booking conflicts with an assessment, evaluation or class. Choose another time or review its participants." });
  });
  it("ends a stalled preview with retry guidance", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockImplementation((_url, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })));
    const result = expect(checkAssessmentConflicts(start, end, "training")).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(12_001);
    await result;
  });
});
