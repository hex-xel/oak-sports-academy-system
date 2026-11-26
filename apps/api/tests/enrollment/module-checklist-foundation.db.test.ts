import {afterAll,beforeAll,describe,expect,it} from "vitest";
import {createSecurityDatabase} from "../helpers/db.js";

const fixture=createSecurityDatabase();
const tables=["module_checklist_attempts","module_checklist_attendance","module_checklist_notifications","module_checklist_choices"];

describe("private module checklist persistence foundation",()=>{
  beforeAll(()=>fixture.connect());afterAll(()=>fixture.close());
  it("enables RLS and exposes no table authority to the runtime",async()=>{
    const rows=await fixture.runtime.$queryRaw<Array<{name:string;rls:boolean;read:boolean;write:boolean}>>`
      SELECT c.relname AS name,c.relrowsecurity AS rls,
        has_table_privilege(current_user,c.oid,'SELECT') AS read,
        has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS write
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname IN('module_checklist_attempts','module_checklist_attendance','module_checklist_notifications','module_checklist_choices')
      ORDER BY c.relname`;
    expect(rows.map(row=>row.name)).toEqual([...tables].sort());
    for(const row of rows) expect(row).toMatchObject({rls:true,read:false,write:false});
  });
  it("binds evidence and notifications to the same Student/module attempt and reserves attendance once",async()=>{
    const rows=await fixture.admin.$queryRaw<Array<{name:string;definition:string}>>`
      SELECT c.conname AS name,pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c
      WHERE c.conrelid IN('public.module_checklist_attendance'::regclass,'public.module_checklist_notifications'::regclass,'public.module_checklist_choices'::regclass)`;
    const definitions=rows.map(row=>row.definition.replaceAll('public.',''));
    expect(definitions.filter(value=>value.includes('REFERENCES module_checklist_attempts(id, "studentId", module)'))).toHaveLength(3);
    expect(definitions.some(value=>value==='UNIQUE ("attemptId", version)')).toBe(true);
    expect(definitions.some(value=>value==='UNIQUE ("assignmentId")')).toBe(true);
    expect(definitions.some(value=>value.includes('REFERENCES attendance_records("assignmentId", "studentId", "sessionId", "entitlementId")'))).toBe(true);
  });
});
