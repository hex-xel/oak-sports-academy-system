/** Own application projection. Review is separate from an actual published appointment. */
export type BeltApplicationStatus={eligible:boolean;pending:{id:string;submittedAt:string}|null;reviewed:{id:string;reviewedAt:string}|null};
/** Curate own application status, allowing older responses without reviewed status.
 * @param raw Untrusted authenticated own response. @returns Safe mutually exclusive status.
 * @throws TypeError on malformed fields. Pure; never infers a booking from review.
 */
export function parseBeltApplicationStatus(raw:unknown):BeltApplicationStatus{
 const invalid=():never=>{throw new TypeError("Invalid evaluation application status");};
 const object=(value:unknown):Record<string,unknown>=>value&&typeof value==="object"&&!Array.isArray(value) ? value as Record<string,unknown> : invalid();
 const uuid=(value:unknown)=>typeof value==="string"&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) ? value : invalid();
 const date=(value:unknown)=>typeof value==="string"&&value.length<=40&&Number.isFinite(Date.parse(value)) ? value : invalid();
 const row=object(raw);if(typeof row.eligible!=="boolean")return invalid();
 const pending=row.pending===null ? null : (()=>{const value=object(row.pending);return {id:uuid(value.id),submittedAt:date(value.submittedAt)};})();
 const reviewed=row.reviewed===null||row.reviewed===undefined ? null : (()=>{const value=object(row.reviewed);return {id:uuid(value.id),reviewedAt:date(value.reviewedAt)};})();
 if(pending&&reviewed||reviewed&&row.eligible)return invalid();
 return {eligible:row.eligible,pending,reviewed};
}
