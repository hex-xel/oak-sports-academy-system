import {describe,expect,it} from "vitest";
import type {AdminAttendanceSession} from "@oak/shared";
import {parseAttendancePage,attendanceTitle} from "../../../web/src/components/admin/attendance/attendance-client.js";

const session:AdminAttendanceSession={id:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",version:1,status:"Published",
  startsAt:"2026-11-20T01:00:00.000Z",endsAt:"2026-11-20T02:00:00.000Z",timezone:"Asia/Manila",trainingKind:"module-1-group",program:null,
  coachName:"Synthetic Coach",areaName:"Synthetic Area",canMark:false,counts:{total:1,present:0,absent:0,unmarked:1}};
const page={date:"2026-11-20",timezone:"Asia/Manila",retrievedAt:"2026-11-20T00:00:00.000Z",items:[session],nextCursor:null};

describe("Admin recorded attendance class identity",()=>{
  it.each(["module-1-group","module-2-group","experienced-group","experienced-elite"] as const)("accepts %s with coherent program and label",trainingKind=>{
    const module=trainingKind.startsWith("module-");
    const row={...session,trainingKind,program:module ? null : "mixed" as const};
    expect(parseAttendancePage({...page,items:[row]},page.date).items[0]).toEqual(row);
    expect(attendanceTitle(row)).toContain(trainingKind==="module-2-group" ? "Module 2" : trainingKind==="module-1-group" ? "Module 1" : trainingKind==="experienced-elite" ? "Elite Training" : "Regular Training");
    expect(attendanceTitle(row)).toContain(trainingKind==="experienced-elite" ? "One-on-One Private Coaching" : "Group Class");
  });
  it("rejects invented kinds, module programs and missing private programs",()=>{
    for(const patch of [{trainingKind:"invented"},{trainingKind:"module-2-group",program:"mixed"},{trainingKind:"experienced-elite",program:null}]){
      expect(()=>parseAttendancePage({...page,items:[{...session,...patch}]},page.date)).toThrow();
    }
  });
});
