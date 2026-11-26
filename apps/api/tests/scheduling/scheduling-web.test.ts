import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server.js";
import { proxyScheduling } from "../../../web/src/lib/scheduling-proxy.js";
import { scheduleRequest, manilaDate, manilaTime, manilaInstant, scheduleBounds, clock12, clock24, sessionInterval, trainingTitle,schedulingReceiptMatches } from "../../../web/src/components/admin/schedule/schedule-client.js";

const token = "c".repeat(64); const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
function incoming(path: string, method = "GET", body?: string, origin = "http://localhost:3000") {
  return new NextRequest(`http://localhost:3000/api/admin/schedule/${path}`, { method,
    headers: { cookie: `oak_admin_session=${token}`, origin, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body }) });
}
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("fixed scheduling BFF boundary", () => {
  it("allows only the explicit paired availability POST with same-origin protection",async()=>{
    vi.stubEnv("API_INTERNAL_URL","http://127.0.0.1:4000");
    const transport=vi.fn().mockImplementation(async()=>new Response("{}",{status:200}));vi.stubGlobal("fetch",transport);
    expect((await proxyScheduling(incoming("availability-pair","POST","{}"),["availability-pair"])).status).toBe(200);
    expect((await proxyScheduling(incoming("availability-pair"),["availability-pair"])).status).toBe(400);
    expect((await proxyScheduling(incoming(`availability-pair/${id}`,"PATCH","{}"),["availability-pair",id])).status).toBe(400);
    expect((await proxyScheduling(incoming("availability-pair","POST","{}","https://foreign.example"),["availability-pair"])).status).toBe(403);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("requires both actual matching windows before acknowledging paired availability",()=>{
    const area="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",other="cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const body={operationId:id,coachId:id,areaId:area,startsAt:"2026-12-01T01:00:00.000Z",endsAt:"2026-12-01T02:00:00.000Z"};
    const action={path:"availability-pair",method:"POST" as const,body,title:"Add availability",summary:"Synthetic common interval",kind:"config" as const};
    const coach={id,coachId:id,areaId:null,startsAt:body.startsAt,endsAt:body.endsAt,version:1};
    const areaWindow={...coach,id:other,coachId:null,areaId:area};
    const receipt={operationId:id,kind:"availability-pair",record:{coach,area:areaWindow}};
    expect(schedulingReceiptMatches(action,receipt)).toBe(true);
    expect(schedulingReceiptMatches(action,{operationId:id})).toBe(false);
    expect(schedulingReceiptMatches(action,{...receipt,record:{coach,area:{...areaWindow,endsAt:body.startsAt}}})).toBe(false);
    expect(schedulingReceiptMatches(action,{...receipt,record:{coach,area:{...areaWindow,id}}})).toBe(false);
  });
  it("keeps private sessions distinct from Group in list and confirmation headlines",()=>{
    expect(trainingTitle("experienced-elite","mixed")).toBe("Elite Training · One-on-One · mixed");
    expect(trainingTitle("module-1-group",null)).toBe("Module 1 · Group");
    expect(trainingTitle("module-2-group",null)).toBe("Module 2 · Group");
    expect(trainingTitle("experienced-group","mixed")).toBe("Experienced · mixed");
  });
  it("allows only enumerated evaluation routes and scoped queries", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockImplementation(async () => new Response("{}", { status: 200 })); vi.stubGlobal("fetch", fetcher);
    for (const path of ["module-3/candidates?limit=20&activity=interactive", "module-3/sessions?from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-02T00%3A00%3A00.000Z"]) {
      expect((await proxyScheduling(incoming(path), path.split("?")[0]!.split("/"))).status).toBe(200);
    }
    for (const path of ["module-3/sessions", ...["save", "publish", "cancel"].map(action => `module-3/sessions/${id}/${action}`)]) {
      expect((await proxyScheduling(incoming(path, "POST", "{}"), path.split("/"))).status).toBe(200);
    }
    expect(fetcher).toHaveBeenCalledTimes(6);
    for (const path of ["module-3/sessions?studentId=foreign", "module-3/candidates?limit=20&limit=10", "module-3/candidates?from=2026-12-01"]) {
      expect((await proxyScheduling(incoming(path), path.split("?")[0]!.split("/"))).status).toBe(400);
    }
    for (const path of [`module-3/sessions/${id}/restore`, `module-3/sessions/not-a-uuid/save`, `module-3/candidates/${id}/publish`]) {
      expect((await proxyScheduling(incoming(path, "POST", "{}"), path.split("/"))).status).toBe(400);
    }
    expect((await proxyScheduling(incoming("module-3/sessions", "POST", "{}", "https://foreign.example"), ["module-3", "sessions"])).status).toBe(403);
    expect(fetcher).toHaveBeenCalledTimes(6);
  });
  it("forwards only the allowlisted target and private cookie token, with no-store", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 })); vi.stubGlobal("fetch", fetcher);
    const response = await proxyScheduling(incoming("config?kind=coach&limit=20"), ["config"]);
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(fetcher.mock.calls[0]?.[0]).toBe("http://127.0.0.1:4000/api/v1/admin/schedule/config?kind=coach&limit=20");
    expect(fetcher.mock.calls[0]?.[1].headers.Authorization).toBe(`Bearer ${token}`);
    expect(JSON.stringify(await response.json())).not.toContain(token);
  });
  it("forwards the available-only query explicitly and still rejects duplicate query values", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 })); vi.stubGlobal("fetch", fetcher);
    const path = `eligible-students?sessionId=${id}&eligibleOnly=true&limit=20`;
    expect((await proxyScheduling(incoming(path), ["eligible-students"])).status).toBe(200);
    expect(fetcher.mock.calls[0]?.[0]).toContain("eligibleOnly=true");
    expect((await proxyScheduling(incoming(`${path}&eligibleOnly=false`), ["eligible-students"])).status).toBe(400);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("blocks missing cookies, cross-origin writes, arbitrary routes and duplicate/foreign queries before fetch", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    expect((await proxyScheduling(new NextRequest("http://localhost:3000/api/admin/schedule/config"), ["config"])).status).toBe(401);
    expect((await proxyScheduling(incoming("sessions", "POST", "{}", "https://foreign.example"), ["sessions"])).status).toBe(403);
    for (const segments of [["https://foreign.example"], ["sessions", ".."], ["sessions", id, "restore"], ["coaches", id, "publish"]]) {
      expect((await proxyScheduling(incoming("sessions", "POST", "{}"), segments)).status).toBe(400);
    }
    for (const path of ["config?kind=coach&kind=area", "config?url=https://foreign.example", "sessions?userId=foreign"]) {
      expect((await proxyScheduling(incoming(path), [path.split("?")[0]!])).status).toBe(400);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("bounds actual streamed JSON bytes and refuses malformed/array payloads", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    for (const body of ["[1]", "null", "{bad"]) expect((await proxyScheduling(incoming("sessions", "POST", body), ["sessions"])).status).toBe(400);
    expect((await proxyScheduling(incoming("sessions", "POST", JSON.stringify({ padding: "x".repeat(9000) })), ["sessions"])).status).toBe(413);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("preserves operation payloads and Retry-After without retries, while masking transport errors", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ code: "RATE_LIMITED", message: "Wait." }), { status: 429, headers: { "Retry-After": "12" } }))
      .mockRejectedValueOnce(new Error("synthetic-private-diagnostic")); vi.stubGlobal("fetch", fetcher);
    const body = JSON.stringify({ operationId: id, expectedVersion: 1, confirmed: true });
    const response = await proxyScheduling(incoming(`sessions/${id}/publish`, "POST", body), ["sessions", id, "publish"]);
    expect(response.status).toBe(429); expect(response.headers.get("Retry-After")).toBe("12"); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1].body).toBe(body);
    const failed = await proxyScheduling(incoming(`sessions/${id}/publish`, "POST", body), ["sessions", id, "publish"]);
    expect(failed.status).toBe(502); expect(JSON.stringify(await failed.json())).not.toContain("synthetic-private-diagnostic");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("Schedule browser time and transport behavior", () => {
  it("uses explicit 12-hour times and custom intervals across midnight", () => {
    expect(clock12("00:00")).toBe("12:00 am"); expect(clock12("12:00")).toBe("12:00 pm");
    expect(clock12("21:30")).toBe("9:30 pm"); expect(clock12("25:00")).toBe("");
    expect(clock24("12", "00", "am")).toBe("00:00"); expect(clock24("9", "30", "pm")).toBe("21:30");
    expect(sessionInterval("2026-12-01", "23:30", "2026-12-02", "01:30").minutes).toBe(120);
    expect(() => sessionInterval("2026-12-01", "09:00", "2026-12-01", "09:00")).toThrow();
  });
  it("keeps Manila midnight and Monday/year boundaries independent of local browser timezone", () => {
    expect(manilaDate("2026-11-08T16:00:00.000Z")).toBe("2026-11-09");
    expect(manilaTime("2026-11-08T16:00:00.000Z")).toBe("00:00");
    expect(manilaInstant("2026-11-09", "00:00")).toBe("2026-11-08T16:00:00.000Z");
    expect(scheduleBounds("2027-01-01", true)).toEqual({ from: "2026-12-28", to: "2027-01-03" });
    expect(scheduleBounds("2026-11-08", true)).toEqual({ from: "2026-11-02", to: "2026-11-08" });
    expect(() => manilaInstant("2026-02-30", "09:00")).toThrow(); expect(() => manilaInstant("2026-11-09", "25:00")).toThrow();
  });
  it("never exposes a Bearer header or automatically retries an uncertain browser mutation", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("offline")); vi.stubGlobal("fetch", fetcher);
    await expect(scheduleRequest(`sessions/${id}/publish`, "POST", { operationId: id, expectedVersion: 1, confirmed: true })).rejects.toMatchObject({ status: 0 });
    expect(fetcher).toHaveBeenCalledTimes(1); expect(fetcher.mock.calls[0]?.[0]).toBe(`/api/admin/schedule/sessions/${id}/publish`);
    expect(fetcher.mock.calls[0]?.[1].headers).toEqual({ "Content-Type": "application/json" });
  });
  it("aborts a stalled request with recoverable feedback rather than spinning indefinitely", async () => {
    vi.useFakeTimers(); const fetcher = vi.fn((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    })); vi.stubGlobal("fetch", fetcher);
    const pending = expect(scheduleRequest("config?kind=bands")).rejects.toMatchObject({ status: 0 });
    await vi.advanceTimersByTimeAsync(12_001); await pending; expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("blocks repeated requests during Retry-After and resumes only on an explicit request", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2000-01-01T00:00:00Z"));
    const fetcher = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "Retry-After": "12" } }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 })); vi.stubGlobal("fetch", fetcher);
    await expect(scheduleRequest("workspace")).rejects.toMatchObject({ status: 429, retryAfterSeconds: 12 });
    await expect(scheduleRequest("workspace")).rejects.toMatchObject({ status: 429 }); expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(12_001); expect(fetcher).toHaveBeenCalledTimes(1);
    await scheduleRequest("workspace"); expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
