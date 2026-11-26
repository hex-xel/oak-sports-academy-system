import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server.js";
import { proxyScheduling } from "../../../web/src/lib/scheduling-proxy.js";
import { schedulingReceiptMatches, type ScheduleAction } from "../../../web/src/components/admin/schedule/schedule-client.js";
const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
describe("reviewed schedule change/cancel browser boundary", () => {
  it("forwards one same-origin cancellation and blocks cross-origin cancellation before fetch", async () => {
    vi.stubEnv("API_INTERNAL_URL", "http://127.0.0.1:4000");
    const receipt = { operationId: id, targetId: id, resource: "session", version: 3, status: "Cancelled", revisionId: id };
    const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify(receipt), { status: 200 })); vi.stubGlobal("fetch", fetcher);
    const incoming = (origin: string) => new NextRequest(`http://localhost:3000/api/admin/schedule/sessions/${id}/cancel`, {
      method: "POST", headers: { cookie: `oak_admin_session=${"c".repeat(64)}`, origin, "Content-Type": "application/json" },
      body: JSON.stringify({ operationId: id, expectedVersion: 2, confirmed: true, reason: "Synthetic cancellation" }),
    });
    const response = await proxyScheduling(incoming("http://localhost:3000"), ["sessions", id, "cancel"]);
    expect(response.status).toBe(200); expect(await response.json()).toEqual(receipt); expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:4000/api/v1/admin/schedule/sessions/${id}/cancel`);
    expect((await proxyScheduling(incoming("https://foreign.example"), ["sessions", id, "cancel"])).status).toBe(403); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("adopts only the locked target, next version and matching action status during recovery", () => {
    const action: ScheduleAction = { path: `sessions/${id}`, method: "PATCH", body: { operationId: id, expectedVersion: 2 }, targetId: id,
      kind: "session", intent: "revise", title: "Change", summary: "Synthetic" };
    const receipt = { operationId: id, targetId: id, resource: "session", version: 3, revisionId: id, status: "Published" };
    expect(schedulingReceiptMatches(action, receipt)).toBe(true);
    for (const patch of [{ operationId: "foreign" }, { targetId: "foreign" }, { version: 2 }, { status: "Draft" }, { revisionId: "invalid" }]) expect(schedulingReceiptMatches(action, { ...receipt, ...patch })).toBe(false);
    expect(schedulingReceiptMatches({ ...action, intent: "cancel" }, { ...receipt, status: "Cancelled" })).toBe(true);
    expect(schedulingReceiptMatches({ ...action, intent: "cancel" }, receipt)).toBe(false);
  });
});
