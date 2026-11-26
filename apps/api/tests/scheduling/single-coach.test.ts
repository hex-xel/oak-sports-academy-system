import { describe, expect, it } from "vitest";
import { singleAcademyCoach } from "../../../web/src/components/admin/schedule/single-coach.js";
const coach = (id: string, active = true) => ({ id, displayName: id, active, version: 1 });

describe("automatic academy coach", () => {
  it("uses the sole active coach while retaining inactive history", () => {
    expect(singleAcademyCoach([coach("historical", false), coach("current")])?.id).toBe("current");
  });
  it("requires a complete, unambiguous active directory", () => {
    expect(singleAcademyCoach([])).toBeNull();
    expect(singleAcademyCoach([coach("a", false)])).toBeNull();
    expect(singleAcademyCoach([coach("a"), coach("b")])).toBeNull();
    expect(singleAcademyCoach([coach("a")], true)).toBeNull();
  });
});
