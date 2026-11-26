import type { StudentHomeActivity, StudentHomeSnapshot, StudentHomeUnsupported, StudentHomeUnrecorded, StudentHomePaidPackage } from "@oak/shared";
import { api, ApiClientError } from "./api";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiClientError("INVALID_RESPONSE");
  }
  return value as Record<string, unknown>;
}

/**
 * Load this signed-in account's Home through the existing bounded native transport.
 * @param userId Current verified account UUID; used to validate response ownership.
 * @param activity Initial loads are background; only explicit refresh/retry is interactive.
 * @returns Validated minimal Home summary, without persisting it.
 * @throws ApiClientError for request/configuration/session/payload failures.
 * @remarks Reuses SecureStore bearer transport and centralized 401 invalidation;
 * no automatic replay, cookie transport or separate session token is introduced.
 */
export async function fetchStudentHome(
  userId: string,
  activity: StudentHomeActivity = "background",
): Promise<StudentHomeSnapshot> {
  if (!uuid.test(userId) || (activity !== "background" && activity !== "interactive")) {
    throw new ApiClientError("API_CONFIGURATION");
  }
  const path = activity === "interactive" ? "/student/home?activity=interactive" : "/student/home";
  return parseStudentHomeSnapshot(await api.request(path, "GET"), userId);
}

function unavailable(value: unknown, availability: "not-recorded" | "not-supported"): void {
  const row = object(value);
  if (row.availability !== availability || row.value !== null) {
    throw new ApiClientError("INVALID_RESPONSE");
  }
}

function emptyTraining(value: unknown): StudentHomeUnrecorded | StudentHomeUnsupported {
  const row = object(value);
  if ((row.availability !== "not-recorded" && row.availability !== "not-supported") || row.value !== null) throw new ApiClientError("INVALID_RESPONSE");
  return { availability: row.availability, value: null };
}
function instant(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new ApiClientError("INVALID_RESPONSE");
  return value;
}
function nextSession(value: unknown, retrievedAt: string): StudentHomeSnapshot["nextSession"] {
  const row = object(value); if (row.availability !== "recorded") return emptyTraining(value);
  const session = object(row.value);
  const identifier = (value: unknown): string => { if (typeof value !== "string" || !uuid.test(value)) throw new ApiClientError("INVALID_RESPONSE"); return value.toLowerCase(); };
  const name = (value: unknown): string => { if (typeof value !== "string" || !value.trim() || value !== value.trim() || value.length > 120) throw new ApiClientError("INVALID_RESPONSE"); return value; };
  const startsAt = instant(session.startsAt); const endsAt = instant(session.endsAt);
  if (startsAt < retrievedAt || endsAt <= startsAt || (Date.parse(endsAt) - Date.parse(startsAt)) % 60_000 !== 0 ||
    session.timezone !== "Asia/Manila" || session.status !== "Published" || session.cancellationReason !== null ||
    typeof session.version !== "number" || !Number.isInteger(session.version) || session.version < 1 || session.version > 2_147_483_647 ||
    !["module-1-group", "module-2-group", "experienced-group", "experienced-elite"].includes(String(session.trainingKind)) ||
    ((session.trainingKind === "module-1-group" || session.trainingKind === "module-2-group") ? session.program !== null : !["kyorugi", "poomsae", "mixed"].includes(String(session.program)))) throw new ApiClientError("INVALID_RESPONSE");
  return { availability: "recorded", value: { id: identifier(session.id), assignmentId: identifier(session.assignmentId), revisionId: identifier(session.revisionId),
    version: session.version, trainingKind: session.trainingKind as "module-1-group" | "module-2-group" | "experienced-group" | "experienced-elite", program: session.program as "kyorugi" | "poomsae" | "mixed" | null,
    coachName: name(session.coachName), areaName: name(session.areaName), startsAt, endsAt, timezone: "Asia/Manila", status: "Published", cancellationReason: null } };
}
function paidPackage(value: unknown, studentType: unknown, retrievedAt: string): StudentHomePaidPackage {
  const row = object(value);
  const startsAt = instant(row.startsAt); const endsAt = instant(row.endsAt);
  const expected = retrievedAt >= endsAt ? "expired" : retrievedAt < startsAt ? "not-started" : "active";
  const white = ["MODULE_1_GROUP", "MODULE_1_GROUP_RENEWAL", "MODULE_2_GROUP_RENEWAL"].includes(String(row.offerCode));
  const renewal = String(row.offerCode).endsWith("_RENEWAL");
  const elite = String(row.offerCode).startsWith("EXPERIENCED_ELITE_");
  if (typeof row.id !== "string" || !uuid.test(row.id) || startsAt >= endsAt || row.timezone !== "Asia/Manila" || row.status !== expected ||
    !["MODULE_1_GROUP", "EXPERIENCED_GROUP_UNIFORM", "EXPERIENCED_GROUP_NO_UNIFORM", "MODULE_1_GROUP_RENEWAL", "MODULE_2_GROUP_RENEWAL", "EXPERIENCED_GROUP_RENEWAL", "EXPERIENCED_ELITE_UNIFORM", "EXPERIENCED_ELITE_NO_UNIFORM", "EXPERIENCED_ELITE_RENEWAL"].includes(String(row.offerCode)) ||
    row.studentType !== studentType || row.studentType !== (white ? "newly-white-belt" : "experienced") ||
    row.currency !== "PHP" || typeof row.amountDueCentavos !== "number" || !Number.isInteger(row.amountDueCentavos) || row.amountDueCentavos < 1 || row.amountDueCentavos > 2_147_483_647 ||
    typeof row.includesUniform !== "boolean" || row.includesUniform !== (!renewal && !String(row.offerCode).endsWith("_NO_UNIFORM")) ||
    row.paidSessions !== 8 || row.bonusSessions !== 2 || row.classMinutes !== (elite ? 60 : 90) || (row.frequency !== 2 && row.frequency !== 3) ||
    (row.availability !== "weekday" && row.availability !== "weekend") ||
    (white ? row.program !== null : !["kyorugi", "poomsae", "mixed"].includes(String(row.program)))) throw new ApiClientError("INVALID_RESPONSE");
  return { id: row.id, offerCode: row.offerCode as StudentHomePaidPackage["offerCode"], studentType: white ? "newly-white-belt" : "experienced",
    amountDueCentavos: row.amountDueCentavos, currency: "PHP", includesUniform: row.includesUniform,
    paidSessions: 8, bonusSessions: 2, classMinutes: elite ? 60 : 90, frequency: row.frequency, availability: row.availability,
    program: row.program as StudentHomePaidPackage["program"], startsAt, endsAt, timezone: "Asia/Manila", status: expected };
}

/**
 * Validate and project an untrusted Home response for the current account.
 * @param value Decoded response, never assumed trustworthy from its TypeScript type.
 * @param expectedUserId Current authenticated account UUID captured before the request.
 * @returns Fresh allowlisted snapshot with no extra server fields retained.
 * @throws ApiClientError/INVALID_RESPONSE for malformed data or a different identity.
 * @remarks Pure; no requests, persistence or logging. Callers must additionally discard
 * stale request/auth generations before rendering this account-bound snapshot.
 */
export function parseStudentHomeSnapshot(value: unknown, expectedUserId: string): StudentHomeSnapshot {
  const row = object(value);
  const student = object(row.student);
  if (typeof expectedUserId !== "string" || !uuid.test(expectedUserId) ||
    typeof student.id !== "string" || !uuid.test(student.id) ||
    student.id.toLowerCase() !== expectedUserId.toLowerCase() ||
    typeof student.greetingName !== "string" || student.greetingName.length > 200 ||
    student.greetingName.trim().length === 0 || student.greetingName !== student.greetingName.trim() ||
    (student.studentType !== null && student.studentType !== "newly-white-belt" && student.studentType !== "experienced") ||
    (row.profileStatus !== "recorded" && row.profileStatus !== "not-recorded") ||
    typeof row.retrievedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.retrievedAt) ||
    !Number.isFinite(Date.parse(row.retrievedAt)) || new Date(row.retrievedAt).toISOString() !== row.retrievedAt) {
    throw new ApiClientError("INVALID_RESPONSE");
  }
  unavailable(row.belt, "not-recorded");
  unavailable(row.moduleProgress, "not-supported");
  const packageRow = object(row.trainingPackage);
  const trainingPackage: StudentHomeSnapshot["trainingPackage"] = packageRow.availability === "recorded"
    ? { availability: "recorded", value: paidPackage(packageRow.value, student.studentType, row.retrievedAt) } : emptyTraining(packageRow);
  let sessionBalance: StudentHomeSnapshot["sessionBalance"];
  const balanceRow = object(row.sessionBalance);
  if (trainingPackage.availability === "recorded") {
    const balance = object(balanceRow.value);
    if (balanceRow.availability !== "recorded" || balance.packageId !== trainingPackage.value.id || typeof balance.total !== "number" || !Number.isInteger(balance.total) || balance.total < 10 || balance.total > 2_147_483_647 ||
      (!trainingPackage.value.offerCode.endsWith("_RENEWAL") && balance.total !== 10) ||
      typeof balance.used !== "number" || !Number.isInteger(balance.used) || balance.used < 0 || balance.used > balance.total ||
      balance.remaining !== balance.total - balance.used) throw new ApiClientError("INVALID_RESPONSE");
    sessionBalance = { availability: "recorded", value: { packageId: trainingPackage.value.id, total: balance.total, used: balance.used, remaining: balance.remaining as number } };
  } else sessionBalance = emptyTraining(balanceRow);
  const unsupported = (): StudentHomeUnsupported => ({ availability: "not-supported", value: null });
  const next = nextSession(row.nextSession, row.retrievedAt);
  if (next.availability === "recorded" && (student.studentType === "newly-white-belt"
    ? !["module-1-group", "module-2-group"].includes(next.value.trainingKind) : student.studentType !== "experienced" || !["experienced-group", "experienced-elite"].includes(next.value.trainingKind))) throw new ApiClientError("INVALID_RESPONSE");
  return {
    student: { id: student.id, greetingName: student.greetingName, studentType: student.studentType },
    profileStatus: row.profileStatus,
    belt: { availability: "not-recorded", value: null },
    trainingPackage, sessionBalance, moduleProgress: unsupported(),
    nextSession: next, retrievedAt: row.retrievedAt,
  };
}
