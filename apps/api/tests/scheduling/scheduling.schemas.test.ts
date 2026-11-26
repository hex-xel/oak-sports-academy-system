import { describe, expect, it } from "vitest";
import { trainingSessionCreateSchema, trainingSessionUpdateSchema, trainingSessionPublishSchema, trainingSessionCancelSchema,
  scheduleRangeSchema, scheduleChangesQuerySchema, schedulingAvailabilitySchema, schedulingResourceCreateSchema,
  schedulingAvailabilityUpdateSchema, schedulingAvailabilityQuerySchema, schedulingResourceQuerySchema,
  schedulingResourceUpdateSchema, trainingDraftUpdateSchema, trainingSessionReviseSchema, schedulingEligibleQuerySchema } from "../../src/modules/scheduling/scheduling.schemas.js";

const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const base = { operationId: id, startsAt: "2026-12-01T01:00:00.000Z", ageBandId: id, coachId: id, areaId: other,
  studentType: "newly-white-belt", capacity: 10, studentIds: [id, other] };

describe("strict scheduling request boundaries", () => {
  it("accepts only explicit paid Group modules 1/2 and keeps evaluation out of Group writes",()=>{
    for(const module of [1,2]) expect(trainingSessionCreateSchema.parse({...base,module})).toMatchObject({module});
    for(const patch of [{module:3},{module:"2"},{module:null},{module:1,studentType:"experienced",program:"mixed"},
      {module:1,classType:"ELITE",capacity:1,studentType:"experienced",program:"mixed",studentIds:[id]}]){
      expect(trainingSessionCreateSchema.safeParse({...base,...patch}).success).toBe(false);
    }
    expect(trainingSessionCreateSchema.parse(base)).not.toHaveProperty("module");
  });
  it("requires Experienced capacity-one Elite while keeping omitted/explicit Group capacity at 3–10",()=>{
    const elite={...base,classType:"ELITE",studentType:"experienced",program:"mixed",capacity:1,studentIds:[id]};
    expect(trainingSessionCreateSchema.parse(elite)).toEqual(elite);
    for(const patch of [{capacity:3},{studentType:"newly-white-belt",program:undefined},{studentIds:[id,other]},{classType:"UNKNOWN"}])expect(trainingSessionCreateSchema.safeParse({...elite,...patch}).success).toBe(false);
    expect(trainingSessionCreateSchema.safeParse({...base,capacity:1}).success).toBe(false);
    expect(trainingSessionCreateSchema.safeParse({...base,classType:"GROUP",capacity:1}).success).toBe(false);
    expect(trainingSessionCreateSchema.parse({...base,classType:"GROUP"})).toEqual({...base,classType:"GROUP"});
  });
  it("requires confirmation/reason for Published revision and refuses forged lifecycle fields", () => {
    const value = { ...base, expectedVersion: 2, confirmed: true, reason: "  Synthetic adjustment  " };
    expect(trainingSessionReviseSchema.parse(value).reason).toBe("Synthetic adjustment");
    for (const patch of [{ confirmed: undefined }, { confirmed: false }, { reason: " " }, { reason: "x".repeat(301) }, { status: "Cancelled" }, { usedSessions: 1 }]) {
      expect(trainingSessionReviseSchema.safeParse({ ...value, ...patch }).success).toBe(false);
    }
  });
  it("keeps Draft final-state editing separate from publication and bounds candidate previews", () => {
    expect(trainingDraftUpdateSchema.safeParse({ ...base, expectedVersion: 1 }).success).toBe(true);
    expect(trainingDraftUpdateSchema.safeParse({ ...base, expectedVersion: 1, confirmed: true }).success).toBe(false);
    expect(schedulingEligibleQuerySchema.parse({ sessionId: id, eligibleOnly: "true" }).eligibleOnly).toBe("true");
    expect(schedulingEligibleQuerySchema.parse({ sessionId: id, limit: "2" })).toEqual({ sessionId: id, limit: 2, eligibleOnly: "false" });
    for (const patch of [{ limit: 51 }, { studentId: other }, { cursor: "bad" }, { search: " " }, { eligibleOnly: "maybe" }, { eligibleOnly: true }, { eligibleOnly: ["true"] }]) {
      expect(schedulingEligibleQuerySchema.safeParse({ sessionId: id, ...patch }).success).toBe(false);
    }
  });
  it("permits Draft rosters below publication minimum and canonicalizes UUID identity", () => {
    expect(trainingSessionCreateSchema.parse({ ...base, operationId: id.toUpperCase() })).toMatchObject({ operationId: id });
    expect(trainingSessionCreateSchema.parse({ ...base, studentIds: [] }).studentIds).toEqual([]);
  });
  it("accepts custom whole-minute intervals and preserves the omitted 90-minute default", () => {
    expect(trainingSessionCreateSchema.safeParse({ ...base, endsAt: "2026-12-01T03:00:00.000Z" }).success).toBe(true);
    expect(trainingSessionCreateSchema.safeParse(base).success).toBe(true);
  });
  it.each([{ capacity: 11 }, { capacity: 2 }, { studentIds: [id, id.toUpperCase()] }, { endsAt: base.startsAt },
    { endsAt: "2026-12-01T00:59:00.000Z" }, { endsAt: "2026-12-01T02:00:00.001Z" },
    { studentId: id }, { state: "PUBLISHED" }, { age: 8 }, { usedSessions: 0 }, { startsAt: "2026-02-30T01:00:00.000Z" },
    { startsAt: "2026-12-01T09:00:00.000+08:00" }, { program: "mixed" }, { studentType: "experienced" },
  ])("rejects malformed/forged session choices %#", patch => { expect(trainingSessionCreateSchema.safeParse({ ...base, ...patch }).success).toBe(false); });
  it("requires correct program and version/explicit lifecycle confirmation", () => {
    expect(trainingSessionCreateSchema.safeParse({ ...base, studentType: "experienced", program: "mixed" }).success).toBe(true);
    expect(trainingSessionUpdateSchema.safeParse(base).success).toBe(false);
    expect(trainingSessionPublishSchema.safeParse({ operationId: id, expectedVersion: 1, confirmed: false }).success).toBe(false);
    expect(trainingSessionCancelSchema.safeParse({ operationId: id, expectedVersion: 1, confirmed: true, reason: "  " }).success).toBe(false);
    expect(trainingSessionCancelSchema.parse({ operationId: id, expectedVersion: 1, confirmed: true, reason: " test " }).reason).toBe("test");
  });
  it("bounds calendar/event reads without accepting a target Student", () => {
    expect(scheduleRangeSchema.safeParse({ from: "2026-11-01", to: "2026-12-12" }).success).toBe(true);
    for (const input of [{ from: "2026-11-01", to: "2026-12-13" }, { from: "2026-02-30", to: "2026-03-01" },
      { from: "2026-12-01", to: "2026-11-01" }, { from: "2026-11-01", to: "2026-11-02", studentId: id }]) {
      expect(scheduleRangeSchema.safeParse(input).success).toBe(false);
    }
    expect(scheduleChangesQuerySchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(scheduleChangesQuerySchema.parse({})).toEqual({ activity: "background", limit: 20 });
  });
  it("requires one availability resource and refuses role/credential fields", () => {
    const window = { operationId: id, coachId: id, startsAt: base.startsAt, endsAt: "2026-12-01T04:00:00.000Z" };
    expect(schedulingAvailabilitySchema.safeParse(window).success).toBe(true);
    expect(schedulingAvailabilitySchema.safeParse({ ...window, areaId: other }).success).toBe(false);
    expect(schedulingAvailabilitySchema.safeParse({ ...window, endsAt: base.startsAt }).success).toBe(false);
    expect(schedulingResourceCreateSchema.safeParse({ operationId: id, displayName: "Demo", role: "ADMIN" }).success).toBe(false);
    expect(schedulingResourceCreateSchema.safeParse({ operationId: id, displayName: "   " }).success).toBe(false);
  });
  it("requires versioned configuration and bounds independent resource/window queries", () => {
    const resource = { operationId: id, expectedVersion: 1, displayName: " Synthetic ", active: false };
    expect(schedulingResourceUpdateSchema.parse(resource).displayName).toBe("Synthetic");
    expect(schedulingResourceUpdateSchema.safeParse({ ...resource, expectedVersion: 0 }).success).toBe(false);
    expect(schedulingResourceUpdateSchema.safeParse({ ...resource, createdById: id }).success).toBe(false);
    const window = { operationId: id, coachId: id, startsAt: base.startsAt, endsAt: "2026-12-01T04:00:00.000Z" };
    expect(schedulingAvailabilityUpdateSchema.safeParse(window).success).toBe(false);
    expect(schedulingAvailabilityUpdateSchema.safeParse({ ...window, expectedVersion: 1 }).success).toBe(true);
    expect(schedulingResourceQuerySchema.parse({ limit: "1", search: " Synthetic ", active: "false" })).toEqual({ limit: 1, search: "Synthetic", active: "false" });
    for (const query of [{ limit: 51 }, { cursor: "invalid" }, { active: "yes" }, { search: " " }, { studentId: id }]) {
      expect(schedulingResourceQuerySchema.safeParse(query).success).toBe(false);
    }
    const range = { from: "2026-12-01", to: "2026-12-02", coachId: id };
    expect(schedulingAvailabilityQuerySchema.safeParse(range).success).toBe(true);
    for (const patch of [{ areaId: other }, { to: "2027-02-01" }, { from: "2026-02-30" }, { to: "2026-11-01" }, { userId: id }]) {
      expect(schedulingAvailabilityQuerySchema.safeParse({ ...range, ...patch }).success).toBe(false);
    }
  });
});
