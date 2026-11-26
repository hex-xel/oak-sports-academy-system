import type {StudentBeltRecord,InitialBeltNotification} from "@oak/shared";
import {api,ApiClientError} from "./api";
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function invalid():never{throw new ApiClientError("INVALID_RESPONSE");}
function object(value:unknown):Record<string,unknown>{return value && typeof value==="object" && !Array.isArray(value) ? value as Record<string,unknown> : invalid();}
function id(value:unknown):string{return typeof value==="string" && uuid.test(value) ? value.toLowerCase() : invalid();}
function instant(value:unknown):string{return typeof value==="string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString()===value ? value : invalid();}

/**
 * Validate an own recorded belt projection, giving recorded promotions precedence over initial awards.
 * @param raw Untrusted server response. @param studentId Current verified account identity.
 * @returns Curated fields only; never derives a belt from classification or payment UI status.
 * @throws Safe INVALID_RESPONSE on a foreign identity, missing fields or incoherent belt/history.
 */
export function parseStudentBeltRecord(raw:unknown,studentId:string):StudentBeltRecord{
  const row=object(raw);if(id(row.studentId)!==id(studentId)) invalid();
  const award=row.initialWhiteBelt===null ? null : object(row.initialWhiteBelt);
  const promotion=row.promotion===null ? null : object(row.promotion);
  const initialWhiteBelt=award ? {id:id(award.id),awardedAt:instant(award.awardedAt)} : null;
  if(promotion && promotion.toBelt!=="Yellow Belt") invalid();
  const promoted=promotion ? {id:id(promotion.id),toBelt:"Yellow Belt" as const,promotedAt:instant(promotion.promotedAt)} : null;
  if(initialWhiteBelt && promoted?.id===initialWhiteBelt.id) invalid();
  const currentBelt=promoted ? "Yellow Belt" : initialWhiteBelt ? "White Belt" : null;
  if(row.currentBelt!==currentBelt) invalid();
  return {studentId:id(row.studentId),currentBelt,initialWhiteBelt,promotion:promoted};
}

/**
 * Fetch only the authenticated account's belt record using the fixed private endpoint.
 * @param studentId Current account used for response validation. @param isCurrent Optional account-generation guard.
 * @returns Validated own record. @throws Safe transport/session/validation errors; no persistence or retries.
 */
export async function fetchStudentBeltRecord(studentId:string,isCurrent?:()=>boolean):Promise<StudentBeltRecord>{
  return parseStudentBeltRecord(await api.request("/student/profile/belts","GET",undefined,true,undefined,false,isCurrent),studentId);
}

/**
 * Project the persisted initial award into a single notification without fabricating history for legacy Students.
 * @param record Validated own belt record. @returns Zero or one immutable event; its ID/time also identify the belt entry.
 * @remarks Pure and read-only; does not mark notifications viewed or infer provider delivery.
 */
export function initialBeltNotifications(record:StudentBeltRecord):readonly InitialBeltNotification[]{
  return record.initialWhiteBelt ? [{id:record.initialWhiteBelt.id,createdAt:record.initialWhiteBelt.awardedAt,kind:"WhiteBeltAwarded"}] : [];
}
