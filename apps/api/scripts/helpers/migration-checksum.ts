import { createHash } from "node:crypto";

/**
 * Match reviewed SQL bytes with only LF/CRLF transport differences permitted.
 * @param sql Repository migration bytes, without trimming, BOM removal or SQL rewriting.
 * @param expected Stored SHA-256 checksum from read-only migration metadata.
 * @returns Whether exact bytes, all-LF or all-CRLF bytes match the stored hash.
 * @throws No intentional errors. Pure; never edits files or migration history.
 */
export function matchesMigrationLineEndings(sql: Buffer, expected: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  const digest = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
  if (digest(sql) === expected) return true;
  const text = sql.toString("utf8");
  if (!Buffer.from(text,"utf8").equals(sql)) return false;
  const lf = text.replace(/\r\n/g,"\n");
  return digest(lf) === expected || digest(lf.replace(/\n/g,"\r\n")) === expected;
}
