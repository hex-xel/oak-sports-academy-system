import { createHash } from "node:crypto";
import { describe,expect,it } from "vitest";
import { matchesMigrationLineEndings } from "../../scripts/helpers/migration-checksum.js";
const hash=(value: string | Buffer)=>createHash("sha256").update(value).digest("hex");
const sql="-- Reviewed fixture\nSELECT 'preserve spaces';\n";
describe("recovery migration checksum transport boundary",()=>{
  it("accepts exact bytes and LF/CRLF in either direction",()=>{
    const crlf=sql.replace(/\n/g,"\r\n");
    expect(matchesMigrationLineEndings(Buffer.from(sql),hash(sql))).toBe(true);
    expect(matchesMigrationLineEndings(Buffer.from(sql),hash(crlf))).toBe(true);
    expect(matchesMigrationLineEndings(Buffer.from(crlf),hash(sql))).toBe(true);
  });
  it.each([sql.replace("SELECT","DELETE"),sql.replace("preserve spaces","preserve  spaces"),sql.trimEnd(),"\uFEFF"+sql])("rejects content, literal, final-newline and BOM changes %#",changed=>{
    expect(matchesMigrationLineEndings(Buffer.from(changed),hash(sql))).toBe(false);
  });
  it("refuses invalid hashes and lossy UTF-8 decoding",()=>{
    expect(matchesMigrationLineEndings(Buffer.from(sql),"bad")).toBe(false);
    expect(matchesMigrationLineEndings(Buffer.from([0xff]),hash("\uFFFD"))).toBe(false);
  });
});
