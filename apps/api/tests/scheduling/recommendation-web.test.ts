import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server.js";
import { proxyScheduling } from "../../../web/src/lib/scheduling-proxy.js";
import { parseRecommendation, scheduleRequest } from "../../../web/src/components/admin/schedule/schedule-client.js";
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe("optional read-only recommendation browser contract", () => {
  it("forwards a bounded same-origin POST as a read and reports no-feasible without unknown-save copy", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ code: "NO_FEASIBLE_SCHEDULE" }), { status: 409 })); vi.stubGlobal("fetch", fetcher);
    const response = await proxyScheduling(new NextRequest("http://localhost:3000/api/admin/schedule/recommendations", { method: "POST",
      headers: { cookie: `oak_admin_session=${"c".repeat(64)}`, origin: "http://localhost:3000", "Content-Type": "application/json" }, body: JSON.stringify({ studentId: id, weekStart: "2026-11-16" }) }), ["recommendations"]);
    expect(response.status).toBe(409); expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(scheduleRequest("recommendations", "POST", { studentId: id, weekStart: "2026-11-16" })).rejects.toMatchObject({ code: "NO_FEASIBLE_SCHEDULE", status: 409, message: expect.stringContaining("No complete schedule") });
  });
  it("rejects foreign or incomplete result identities before displaying suggested classes", () => {
    expect(() => parseRecommendation({ studentId: id, weekStart: "2026-11-16", targetCount: 2, selections: [] }, id, "2026-11-16")).toThrow();
    expect(() => parseRecommendation({ studentId: "foreign", selections: [] }, id, "2026-11-16")).toThrow();
  });
});
