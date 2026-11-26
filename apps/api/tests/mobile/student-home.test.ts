import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("expo-secure-store", () => ({}));
import { createStudentHomeState } from "../../../mobile/features/home/home-state.js";
import { parseStudentHomeSnapshot } from "../../../mobile/lib/student-home-api.js";
import { ApiClientError, createApiClient } from "../../../mobile/lib/api.js";

const alice = "00000000-0000-4000-8000-000000000001";
const bob = "00000000-0000-4000-8000-000000000002";
function snapshot(id = alice) {
  return {
    student: { id, greetingName: "Synthetic Student", studentType: "experienced" },
    profileStatus: "recorded", belt: { availability: "not-recorded", value: null },
    trainingPackage: { availability: "not-supported", value: null },
    sessionBalance: { availability: "not-supported", value: null },
    moduleProgress: { availability: "not-supported", value: null },
    nextSession: { availability: "not-supported", value: null }, retrievedAt: "2026-11-09T01:00:00.000Z",
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("real next-session Home contract", () => {
  const next = { id: alice, assignmentId: bob, revisionId: "00000000-0000-4000-8000-000000000003", version: 2,
    trainingKind: "experienced-group", program: "mixed", coachName: "Synthetic Coach", areaName: "Synthetic Area",
    startsAt: "2026-11-09T02:00:00.000Z", endsAt: "2026-11-09T04:00:00.000Z", timezone: "Asia/Manila", status: "Published", cancellationReason: null };
  it("allowlists a real future class and preserves empty/older unsupported states", () => {
    const parsed = parseStudentHomeSnapshot({ ...snapshot(), nextSession: { availability: "recorded", value: { ...next, roster: [bob] } } }, alice);
    expect(parsed.nextSession).toEqual({ availability: "recorded", value: next });
    expect(parseStudentHomeSnapshot({ ...snapshot(), nextSession: { availability: "not-recorded", value: null } }, alice).nextSession).toEqual({ availability: "not-recorded", value: null });
    expect(parseStudentHomeSnapshot(snapshot(), alice).nextSession).toEqual({ availability: "not-supported", value: null });
    const elite={...next,trainingKind:"experienced-elite"};
    const module2={...next,trainingKind:"module-2-group",program:null};
    const white={...snapshot(),student:{...snapshot().student,studentType:"newly-white-belt"}};
    expect(parseStudentHomeSnapshot({...white,nextSession:{availability:"recorded",value:module2}},alice).nextSession).toEqual({availability:"recorded",value:module2});
    expect(()=>parseStudentHomeSnapshot({...white,nextSession:{availability:"recorded",value:{...module2,program:"mixed"}}},alice)).toThrow();
    expect(()=>parseStudentHomeSnapshot({...snapshot(),nextSession:{availability:"recorded",value:module2}},alice)).toThrow();
    expect(parseStudentHomeSnapshot({...snapshot(),nextSession:{availability:"recorded",value:elite}},alice).nextSession).toEqual({availability:"recorded",value:elite});
    expect(()=>parseStudentHomeSnapshot({...snapshot(),student:{...snapshot().student,studentType:"newly-white-belt"},nextSession:{availability:"recorded",value:elite}},alice)).toThrow();
  });
  it("rejects ongoing/cancelled, malformed or inconsistent session data", () => {
    for (const patch of [{ startsAt: "2026-11-09T00:00:00.000Z" }, { status: "Cancelled", cancellationReason: "Cancelled" },
      { revisionId: "foreign" }, { endsAt: next.startsAt }, { timezone: "UTC" }, { version: 0 }, { coachName: " " }, { program: null }]) {
      expect(() => parseStudentHomeSnapshot({ ...snapshot(), nextSession: { availability: "recorded", value: { ...next, ...patch } } }, alice)).toThrow();
    }
  });
});
afterEach(() => vi.useRealTimers());

describe("Home response validation", () => {
  const packageId = "00000000-0000-4000-8000-000000000003";
  const paid = {
    id: packageId, offerCode: "EXPERIENCED_GROUP_NO_UNIFORM", studentType: "experienced", amountDueCentavos: 399900,
    currency: "PHP", includesUniform: false, paidSessions: 8, bonusSessions: 2, classMinutes: 90, frequency: 2,
    availability: "weekday", program: "mixed", startsAt: "2026-11-01T01:00:00.000Z", endsAt: "2026-12-01T01:00:00.000Z",
    timezone: "Asia/Manila", status: "active",
  };
  const recorded = () => ({ ...snapshot(), trainingPackage: { availability: "recorded", value: { ...paid } },
    sessionBalance: { availability: "recorded", value: { packageId, total: 10, used: 0, remaining: 10 } } });
  it.each(["EXPERIENCED_ELITE_UNIFORM","EXPERIENCED_ELITE_NO_UNIFORM","EXPERIENCED_ELITE_RENEWAL"])("accepts frozen private terms for %s and rejects Group-duration substitution",offerCode=>{
    const value={...paid,offerCode,classMinutes:60,includesUniform:offerCode==="EXPERIENCED_ELITE_UNIFORM"};
    const row={...recorded(),trainingPackage:{availability:"recorded",value}};
    expect(parseStudentHomeSnapshot(row,alice).trainingPackage).toEqual(row.trainingPackage);
    for(const patch of [{classMinutes:90},{program:null},{includesUniform:!value.includesUniform}])expect(()=>parseStudentHomeSnapshot({...row,trainingPackage:{availability:"recorded",value:{...value,...patch}}},alice)).toThrow();
  });
  it("accepts renewal totals above ten with frozen terms and rejects malformed/first-package inflation", () => {
    const row = recorded(); const renewal = { ...row, trainingPackage: { availability: "recorded", value: { ...paid,
      offerCode: "EXPERIENCED_GROUP_RENEWAL", frequency: 3, availability: "weekend" } },
      sessionBalance: { availability: "recorded", value: { packageId, total: 13, used: 11, remaining: 2 } } };
    expect(parseStudentHomeSnapshot(renewal, alice).sessionBalance).toEqual(renewal.sessionBalance);
    expect(() => parseStudentHomeSnapshot(renewal, bob)).toThrow();
    for (const balance of [{ total: 13, used: 14, remaining: -1 }, { total: 13, used: 11, remaining: 3 },
      { total: 2_147_483_648, used: 0, remaining: 2_147_483_648 }]) {
      expect(() => parseStudentHomeSnapshot({ ...renewal, sessionBalance: { availability: "recorded", value: { packageId, ...balance } } }, alice)).toThrow();
    }
    expect(() => parseStudentHomeSnapshot({ ...row, sessionBalance: renewal.sessionBalance }, alice)).toThrow();
    const white = { ...renewal, student: { ...row.student, studentType: "newly-white-belt" },
      trainingPackage: { availability: "recorded", value: { ...renewal.trainingPackage.value, offerCode: "MODULE_2_GROUP_RENEWAL", studentType: "newly-white-belt", program: null } } };
    expect(parseStudentHomeSnapshot(white, alice).trainingPackage).toEqual(white.trainingPackage);
  });
  it("reconciles explicit Home refresh after attendance consumption and audited reset without changing paid terms", async () => {
    let used = 0;
    const load = vi.fn(async (_userId: string, _activity: string) => ({ ...recorded(),
      sessionBalance: { availability: "recorded", value: { packageId, total: 10, used, remaining: 10 - used } } }));
    const state = createStudentHomeState(load); state.setAccount(alice); await state.load("background");
    used = 1; await state.load("interactive");
    expect(state.getSnapshot().snapshot?.sessionBalance).toMatchObject({ value: { used: 1, remaining: 9 } });
    expect(state.getSnapshot().snapshot?.trainingPackage).toEqual(recorded().trainingPackage);
    used = 0; await state.load("interactive");
    expect(state.getSnapshot().snapshot?.sessionBalance).toMatchObject({ value: { used: 0, remaining: 10 } });
    expect(load.mock.calls.map(call => call[1])).toEqual(["background", "interactive", "interactive"]);
    state.setAccount(null); expect(state.getSnapshot().snapshot).toBeNull();
  });
  it("accepts recorded frozen package/balance and strips extra authority fields", () => {
    const row = recorded();
    expect(parseStudentHomeSnapshot({ ...row, trainingPackage: { availability: "recorded", value: { ...paid, reference: "private" } } }, alice)).toEqual(row);
    const absent = { ...snapshot(), trainingPackage: { availability: "not-recorded", value: null }, sessionBalance: { availability: "not-recorded", value: null } };
    expect(parseStudentHomeSnapshot(absent, alice)).toEqual(absent);
  });
  it("validates exact expiry against server retrieval time and rejects incoherent grant/balance/type", () => {
    const row = recorded();
    const expired = { ...row, retrievedAt: paid.endsAt, trainingPackage: { availability: "recorded", value: { ...paid, status: "expired" } } };
    expect(parseStudentHomeSnapshot(expired, alice)).toEqual(expired);
    for (const changed of [
      { ...expired, trainingPackage: row.trainingPackage },
      { ...row, sessionBalance: { availability: "recorded", value: { packageId: bob, total: 10, used: 0, remaining: 10 } } },
      { ...row, sessionBalance: { availability: "recorded", value: { packageId, total: 10, used: 1, remaining: 10 } } },
      { ...row, trainingPackage: { availability: "recorded", value: { ...paid, amountDueCentavos: -1 } } },
      { ...row, trainingPackage: { availability: "recorded", value: { ...paid, studentType: "newly-white-belt" } } },
      { ...row, trainingPackage: { availability: "recorded", value: { ...paid, endsAt: paid.startsAt } } },
    ]) expect(() => parseStudentHomeSnapshot(changed, alice)).toThrow(ApiClientError);
  });
  it("projects only safe fields and accepts both student types or legacy absence", () => {
    const input = { ...snapshot(), secret: "discard", student: { ...snapshot().student, passwordHash: "discard" } };
    expect(parseStudentHomeSnapshot(input, alice)).toEqual(snapshot());
    expect(parseStudentHomeSnapshot({ ...snapshot(), student: { ...snapshot().student, studentType: "newly-white-belt" } }, alice)
      .student.studentType).toBe("newly-white-belt");
    expect(parseStudentHomeSnapshot({ ...snapshot(), profileStatus: "not-recorded", student: { ...snapshot().student, studentType: null } }, alice)
      .student.studentType).toBeNull();
  });
  it.each([
    null, { ...snapshot(), student: { ...snapshot().student, id: bob } },
    { ...snapshot(), student: { ...snapshot().student, greetingName: " " } },
    { ...snapshot(), student: { ...snapshot().student, greetingName: "a".repeat(201) } },
    { ...snapshot(), student: { ...snapshot().student, studentType: "ADMIN" } },
    { ...snapshot(), belt: { availability: "recorded", value: "Yellow Belt" } },
    { ...snapshot(), sessionBalance: { availability: "not-supported", value: 10 } },
    { ...snapshot(), retrievedAt: "2026-02-30T00:00:00.000Z" },
  ])("rejects malformed, invented or foreign-account payload %#", input => {
    expect(() => parseStudentHomeSnapshot(input, alice)).toThrow(ApiClientError);
  });
});

describe("current-account Home lifecycle", () => {
  it("coalesces simultaneous refreshes and uses background only for initial load", async () => {
    const waiting = deferred<unknown>();
    const fetch = vi.fn().mockReturnValueOnce(waiting.promise).mockResolvedValue(snapshot());
    const state = createStudentHomeState(fetch);
    state.setAccount(alice);
    const first = state.load();
    const duplicate = state.load("interactive");
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(state.getSnapshot().status).toBe("loading");
    waiting.resolve(snapshot());
    await Promise.all([first, duplicate]);
    await state.load("interactive");
    expect(fetch.mock.calls.map(call => call[1])).toEqual(["background", "interactive"]);
    expect(state.getSnapshot().status).toBe("loaded");
  });
  it("marks same-account cached data stale on offline refresh and recovers on explicit retry", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(snapshot())
      .mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR")).mockResolvedValue(snapshot());
    const state = createStudentHomeState(fetch);
    state.setAccount(alice);
    await state.load();
    await state.load("interactive");
    expect(state.getSnapshot()).toMatchObject({ status: "stale", snapshot: snapshot() });
    expect(state.getSnapshot().error).toContain("connection");
    await state.load("interactive");
    expect(state.getSnapshot()).toMatchObject({ status: "loaded", error: null });
  });
  it("turns first-load transport timeout into usable feedback without replay", async () => {
    vi.useFakeTimers();
    const transport = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const api = createApiClient({ baseUrl: () => "https://synthetic.example.test/api/v1", fetch: transport,
      readToken: async () => "synthetic", timeoutMs: 10_000 });
    const state = createStudentHomeState(() => api.request("/student/home", "GET"));
    state.setAccount(alice);
    const load = state.load();
    await vi.advanceTimersByTimeAsync(10_000);
    await load;
    expect(state.getSnapshot()).toMatchObject({ status: "error", snapshot: null });
    expect(state.getSnapshot().error).toContain("timed out");
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("rejects invalid server data rather than showing fabricated empty success", async () => {
    const state = createStudentHomeState(async () => ({ ...snapshot(), student: { id: bob } }));
    state.setAccount(alice);
    await state.load();
    expect(state.getSnapshot()).toMatchObject({ status: "error", snapshot: null });
  });
  it("releases the request lock after a synchronously throwing adapter", async () => {
    const fetch = vi.fn().mockImplementationOnce(() => { throw new Error("private adapter detail"); })
      .mockResolvedValueOnce(snapshot());
    const state = createStudentHomeState(fetch);
    state.setAccount(alice);
    await state.load();
    expect(state.getSnapshot()).toMatchObject({ status: "error", snapshot: null });
    expect(state.getSnapshot().error).not.toContain("private adapter detail");
    await state.load("interactive");
    expect(state.getSnapshot().status).toBe("loaded");
  });
  it.each([401, 403])("clears old private data after authorization rejection %s", async status => {
    const fetch = vi.fn().mockResolvedValueOnce(snapshot()).mockRejectedValueOnce(new ApiClientError("FORBIDDEN", status));
    const state = createStudentHomeState(fetch);
    state.setAccount(alice);
    await state.load();
    await state.load("interactive");
    expect(state.getSnapshot()).toMatchObject({ status: "error", snapshot: null });
  });
  it("clears immediately on account change and ignores the earlier account's late reply", async () => {
    const old = deferred<unknown>();
    const fetch = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(snapshot(bob));
    const state = createStudentHomeState(fetch);
    state.setAccount(alice);
    const first = state.load();
    await Promise.resolve();
    state.setAccount(bob);
    expect(state.getSnapshot()).toMatchObject({ status: "idle", snapshot: null });
    await state.load();
    old.resolve(snapshot());
    await first;
    expect(state.getSnapshot().snapshot?.student.id).toBe(bob);
  });
  it("prevents an old same-account request from overwriting a new login generation", async () => {
    const old = deferred<unknown>();
    const fetch = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...snapshot(), student: { ...snapshot().student, greetingName: "New login" } });
    const state = createStudentHomeState(fetch);
    state.setAccount(alice);
    const first = state.load();
    await Promise.resolve();
    state.setAccount(null);
    state.setAccount(alice);
    await state.load();
    old.resolve(snapshot());
    await first;
    expect(state.getSnapshot().snapshot?.student.greetingName).toBe("New login");
  });
  it("keeps memory empty after disposal even when a request finishes later", async () => {
    const late = deferred<unknown>();
    const state = createStudentHomeState(() => late.promise);
    state.setAccount(alice);
    const first = state.load();
    await Promise.resolve();
    state.setAccount(null);
    late.resolve(snapshot());
    await first;
    expect(state.getSnapshot()).toEqual({ status: "idle", snapshot: null, error: null });
  });
  it("does not even start an abandoned queued load after account cleanup", async () => {
    const fetch = vi.fn().mockResolvedValue(snapshot());
    const state = createStudentHomeState(fetch);
    state.setAccount(alice);
    const load = state.load();
    state.setAccount(null);
    await load;
    expect(fetch).not.toHaveBeenCalled();
    expect(state.getSnapshot().snapshot).toBeNull();
  });
});
