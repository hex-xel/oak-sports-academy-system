import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSecurityDatabase } from "../helpers/db.js";

const fixture = createSecurityDatabase();
describe("production Manila calendar-month package validity", () => {
  beforeAll(() => fixture.connect());
  afterAll(() => fixture.close());
  it.each([
    ["2027-01-31T02:00:00.000Z", "2027-02-28T02:00:00.000Z"],
    ["2028-01-31T02:00:00.000Z", "2028-02-29T02:00:00.000Z"],
    ["2027-01-15T02:00:00.000Z", "2027-02-15T02:00:00.000Z"],
    ["2026-12-31T16:15:20.123Z", "2027-01-31T16:15:20.123Z"],
    ["2028-02-29T15:59:59.999Z", "2028-03-29T15:59:59.999Z"],
    ["2027-03-31T01:00:00.000Z", "2027-04-30T01:00:00.000Z"],
  ])("adds one local month from %s with last-day clamp", async (start, expectedEnd) => {
    const rows = await fixture.runtime.$queryRaw<Array<{ end: Date }>>`
      SELECT public.oak_package_month_end(${new Date(start)}::timestamptz) AS end`;
    expect(rows[0]?.end.toISOString()).toBe(expectedEnd);
  });
  it("is active immediately before the end and inactive at the exact end", async () => {
    const rows = await fixture.runtime.$queryRaw<Array<{ before: boolean; at: boolean; after: boolean }>>`
      WITH bounds AS (SELECT public.oak_package_month_end('2027-01-31T02:00:00Z'::timestamptz) AS ends)
      SELECT ends>'2027-02-28T01:59:59.999Z'::timestamptz AS before,
        ends>'2027-02-28T02:00:00Z'::timestamptz AS at,
        ends>'2027-02-28T02:00:00.001Z'::timestamptz AS after FROM bounds`;
    expect(rows).toEqual([{ before: true, at: false, after: false }]);
  });
});
