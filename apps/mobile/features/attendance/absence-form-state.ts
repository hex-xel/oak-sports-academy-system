import type { AbsenceSubmissionReceipt, OwnAbsenceRequestDetail, OwnAttendanceSession, SubmitAbsenceExplanationRequest } from "@oak/shared";
import { RegistrationImageError, type RegistrationImage } from "../../lib/registration-image";
import type { AbsenceUploadIntent } from "../../lib/absence-evidence-api";
import { ApiClientError } from "../../lib/api";

type Evidence = { evidenceId: string; state: "Ready" | "Pending" | "CleanupPending" | "Unavailable" };
/** Trusted own adapters, injected so recovery/account cleanup can be verified without native picker modules. */
export type AbsenceFormGateway = Readonly<{
  submit: (userId: string, attendanceId: string, request: SubmitAbsenceExplanationRequest) => Promise<AbsenceSubmissionReceipt>;
  operation: (userId: string, attendanceId: string, operationId: string) => Promise<AbsenceSubmissionReceipt>;
  detail: (userId: string, attendanceId: string, requestId: string, cursor?: string | null, interactive?: boolean) => Promise<OwnAbsenceRequestDetail>;
  upload: (intent: AbsenceUploadIntent, image: RegistrationImage) => Promise<Evidence>;
  status: (intent: AbsenceUploadIntent) => Promise<Evidence>;
  remove: (intent: AbsenceUploadIntent) => Promise<Evidence>;
}>;
/** Volatile private draft; never persisted or sent to audit/analytics. */
export type AbsenceFormView = Readonly<{
  text: string; image: RegistrationImage | null; evidence: Evidence | null; busy: string | null;
  unknownUpload: boolean; unknownSubmit: boolean; blocked: boolean; error: string | null; retryAt: number;
  receipt: AbsenceSubmissionReceipt | null; detail: OwnAbsenceRequestDetail | null;
}>;
/**
 * Create a single own attendance draft with stable write intents, explicit recovery and stale-generation cleanup.
 * @param userId Route identity. @param row Selected own record. @param gateway Bounded reviewed adapters.
 * @param operationId UUID factory. @param now Clock injection for cooldown tests.
 * @param historyRequestId Optional closed-episode request; every write action stays disabled in this mode.
 * @returns Observable draft actions; dispose clears PHI and prevents late results from publishing.
 * @remarks Unknown submissions freeze their exact payload; no automatic replay, polling, refund or credit qualification.
 */
export function createAbsenceFormState(userId: string, row: OwnAttendanceSession, gateway: AbsenceFormGateway, operationId: () => string, now = Date.now, historyRequestId?: string) {
  const initial = (): AbsenceFormView => ({ text: "", image: null, evidence: null, busy: null, unknownUpload: false, unknownSubmit: false, blocked: false, error: null, retryAt: 0, receipt: null, detail: null });
  let state = initial(), generation = 0, active = true; let pending: Promise<void> | null = null;
  let uploadIntent: AbsenceUploadIntent | null = null; let submitIntent: SubmitAbsenceExplanationRequest | null = null;
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<AbsenceFormView>) => { state = { ...state, ...patch }; listeners.forEach(fn => fn()); };
  const currentRequest = () => state.detail?.history[0] ?? state.detail?.request;
  const canWrite = () => !historyRequestId && row.mark === "Absent" && (state.detail
    ? state.detail.mark === "Absent" && state.detail.attendanceVersion === row.attendanceVersion && currentRequest()?.supersededAt === null && currentRequest()?.state === "Rejected"
    : !row.request || row.request.state === "Rejected");
  const canEdit = () => active && !pending && canWrite() && !state.unknownSubmit && !state.receipt && !state.blocked;
  const conflict = () => new ApiClientError("ATTENDANCE_CONFLICT", 409);
  function failure(e: unknown) {
    if (e instanceof RegistrationImageError) { publish({ error: "Choose a readable JPG or PNG within the image limits." }); return; }
    const error = e instanceof ApiClientError ? e : new ApiClientError("INVALID_RESPONSE");
    if (error.status === 401 || error.status === 403) { uploadIntent = null; submitIntent = null; publish({ ...initial(), blocked: true, error: "This record is unavailable. Close and check your session in Profile." }); return; }
    const retryAt = error.status === 429 ? now() + (error.retryAfter && /^\d{1,6}$/.test(error.retryAfter) ? Math.max(1, Number(error.retryAfter)) : 60) * 1000 : state.retryAt;
    publish({ retryAt, error: error.status === 429 ? "Too many requests. Wait before retrying."
      : error.code === "ATTENDANCE_CONFLICT" ? "The record or image changed. Refresh attendance before a new submission."
      : error.code === "UPLOAD_INVALID" ? "Choose a readable JPG or PNG within the image limits."
      : error.code === "VALIDATION_ERROR" ? "Check your explanation and selected image, then try again."
      : error.code === "TIMEOUT" ? "The request timed out. Check the original result before retrying."
      : "Could not complete the request. Check your connection, then retry." });
  }
  function run(label: string, work: (valid: () => boolean) => Promise<void>) {
    if (!active || state.retryAt > now()) return Promise.resolve(); if (pending) return pending;
    const stamp = generation; const valid = () => active && stamp === generation; publish({ busy: label, error: null });
    pending = Promise.resolve().then(async () => { if (!valid()) return;
      try { await work(valid); } catch (e) { if (valid()) failure(e); }
      finally { if (valid()) { pending = null; publish({ busy: null }); } }
    }); return pending;
  }
  const unknown = (e: unknown) => !(e instanceof RegistrationImageError) && (!(e instanceof ApiClientError) || e.status === 0 || e.status >= 500);
  function accept(receipt: AbsenceSubmissionReceipt) { publish({ receipt, unknownSubmit: false, text: "", image: null, error: null }); }
  function history(more = false, interactive = false) { return run("Loading explanation history…", async valid => {
    const requestId = historyRequestId ?? state.receipt?.requestId ?? row.request?.id; if (!requestId || !row.attendanceId) return;
    const before = state.detail; const cursor = more ? before?.nextCursor ?? null : null; if (more && !cursor) return;
    const detail = await gateway.detail(userId, row.attendanceId, requestId, cursor, interactive); if (!valid()) return;
    if (more && before && (detail.nextCursor === cursor || detail.history.some(item => before.history.some(old => old.id === item.id)) ||
      (before.history.at(-1) && detail.history[0] && detail.history[0].version >= before.history.at(-1)!.version))) throw conflict();
    publish({ detail: more && before ? { ...detail, history: [...before.history, ...detail.history] } : detail });
  }); }
  return {
    getSnapshot: () => state, subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    activate: () => { active = true; },
    dispose: () => { active = false; generation++; pending = null; uploadIntent = null; submitIntent = null; state = initial(); listeners.forEach(fn => fn()); },
    text: (value: string) => { if (canEdit() && value.length <= 500) { submitIntent = null; publish({ text: value }); } },
    select: (image: RegistrationImage) => { if (canEdit() && !state.unknownUpload && !state.evidence) { submitIntent = null; uploadIntent = null; publish({ image, error: null }); } },
    history,
    upload: () => run("Uploading supporting image…", async valid => {
      if (!state.image || !canWrite() || state.evidence?.state === "Ready" || state.receipt || state.unknownSubmit || state.blocked || !row.attendanceId) return;
      uploadIntent ??= { attendanceId: row.attendanceId, attendanceVersion: row.attendanceVersion, operationId: operationId() };
      try { const result = await gateway.upload(uploadIntent, state.image); if (valid()) publish({ evidence: result, unknownUpload: result.state === "Pending" }); }
      catch (e) { if (valid()) {
        if (e instanceof RegistrationImageError || (e instanceof ApiClientError && ["UPLOAD_INVALID", "VALIDATION_ERROR"].includes(e.code) && !state.unknownUpload)) uploadIntent = null;
        publish({ unknownUpload: state.unknownUpload || unknown(e) });
      } throw e; }
    }),
    recoverUpload: () => run("Checking original image upload…", async valid => {
      if (!uploadIntent) return; const result = await gateway.status(uploadIntent); if (!valid()) return;
      publish({ evidence: result, unknownUpload: result.state === "Pending" });
    }),
    remove: () => run("Removing supporting image…", async valid => {
      if (state.unknownSubmit || state.receipt) return;
      if (uploadIntent) { const result = await gateway.remove(uploadIntent); if (!valid()) return;
        publish({ evidence: result.state === "CleanupPending" ? result : null, image: null, unknownUpload: false });
        if (result.state !== "CleanupPending") uploadIntent = null;
      } else publish({ image: null, evidence: null, unknownUpload: false });
      submitIntent = null;
    }),
    submit: () => run("Submitting explanation…", async valid => {
      if (historyRequestId || state.receipt || state.blocked || !row.attendanceId) return;
      if (!submitIntent) {
        if (!canWrite()) throw conflict();
        const text = state.text.trim();
        if (!text || text.length > 500) { publish({ error: "Enter an explanation between 1 and 500 characters." }); return; }
        if (state.unknownUpload || (state.image && state.evidence?.state !== "Ready")) { publish({ error: "Upload the selected image, check its original result, or remove it before submitting." }); return; }
        submitIntent = { operationId: operationId(), expectedAttendanceVersion: row.attendanceVersion, explanation: text,
          ...(state.image && state.evidence?.state === "Ready" ? { evidenceId: state.evidence.evidenceId } : {}) };
      }
      try { const receipt = await gateway.submit(userId, row.attendanceId, submitIntent); if (valid()) accept(receipt); }
      catch (e) { if (valid()) publish({ unknownSubmit: state.unknownSubmit || unknown(e), blocked: !state.unknownSubmit && e instanceof ApiClientError && e.status === 409 }); throw e; }
    }),
    recoverSubmit: () => run("Checking original submission…", async valid => {
      if (!submitIntent || !row.attendanceId) return;
      const receipt = await gateway.operation(userId, row.attendanceId, submitIntent.operationId); if (valid()) accept(receipt);
    }),
  };
}
