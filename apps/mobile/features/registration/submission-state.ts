import type { RegistrationReceipt, RegistrationProfile } from "@oak/shared";
import { ApiClientError } from "../../lib/api";
import type { createRegistrationApi } from "../../lib/registration-api";
import { readRegistrationImage, RegistrationImageError, type RegistrationImage } from "../../lib/registration-image";
import type { UploadSlot } from "./types";

/** Volatile frozen final intent; never written to SecureStore, logs or another draft database. */
export type SubmissionIntent = Readonly<{ profile: RegistrationProfile;
  trialSlot?: Readonly<{ id: string; version: number }>;
  images: Readonly<{ photo2x2: RegistrationImage; validId: RegistrationImage; validIdBack?: RegistrationImage }> }>;

/** Progress/error feedback, not an authentication identity or a persisted profile. */
export type SubmissionState = Readonly<{ phase: "idle" | "checking" | "agreements" | "photo" | "id" | "idBack" | "submitting";
  message: string | null; receipt: RegistrationReceipt | null; needsConfirmation: boolean;
  blockedUntil: number; errorCode: string | null; invalidImageSlot: UploadSlot | null }>;

/** Trusted native/test adapters, separate from the login client and its storage callbacks. */
export type SubmissionDependencies = Readonly<{
  api: Pick<ReturnType<typeof createRegistrationApi>, "current" | "agreements" | "upload" | "submit">;
  newId: () => string;
  readImage?: (image: RegistrationImage) => Promise<Blob>;
}>;

/**
 * Build ordered, resumable-in-memory consent, document uploads and finalization.
 * @param dependencies Independent registration transport, secure UUIDs and local reader.
 * @returns Observable state, explicit submit and cancellation; no disk persistence or login.
 * @remarks Network ambiguity requires a progress-only action before explicit retry. Successful
 * stages are reused; same operation IDs retry lost replies. A Pending upload conflict rotates
 * only that failed attempt for the next explicit retry. SQL prevents old attempts from attaching
 * twice. An unmount drops volatile draft/operation metadata; server current can recover a receipt.
 */
export function createSubmissionState(dependencies: SubmissionDependencies) {
  let state: SubmissionState = { phase: "idle", message: null, receipt: null, needsConfirmation: false, blockedUntil: 0, errorCode: null, invalidImageSlot: null };
  const listeners = new Set<() => void>(); let generation = 0;
  let plan: { token: string; intent: SubmissionIntent; agreementId: string; submitId: string;
    uploadIds: Record<UploadSlot, string>; documentIds: Partial<Record<UploadSlot, string>>;
    consentId?: string } | null = null;
  const publish = (patch: Partial<SubmissionState>) => { state = Object.freeze({ ...state, ...patch }); listeners.forEach(fn => fn()); };
  const read = dependencies.readImage ?? readRegistrationImage;
  return {
    /** Return immutable progress snapshot. No side effects. */
    getSnapshot: () => state,
    /** Subscribe UI feedback; cleanup removes this listener only. */
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    /**
     * Run one explicit action against a verified proof and complete local intent.
     * @param token Verified proof supplied by the wizard's separate confirmed lifecycle.
     * @param intent Validated local profile/files after all three agreements are accepted.
     * @returns True only for a server receipt; false for busy, progress-only or recoverable failure.
     * @remarks No mutation auto-retry. Edits create a new plan after progress confirmation;
     * callback generations prevent obsolete requests from advancing or sending the next stage.
     */
    async submit(token: string, intent: SubmissionIntent): Promise<boolean> {
      if (state.phase !== "idle" || state.receipt || Date.now() < state.blockedUntil) return false;
      const current = ++generation; let stage: SubmissionState["phase"] = "checking";
      const live = () => current === generation;
      const progressOnly = state.needsConfirmation;
      publish({ phase: "checking", message: null, errorCode: null, invalidImageSlot: null });
      try {
        const progress = await dependencies.api.current(token);
        if (!live()) return false;
        if (progress.next === "await-assessment") {
          plan = null; publish({ receipt: progress.receipt, needsConfirmation: false }); return true;
        }
        if (!progress.verified) throw new ApiClientError("REGISTRATION_EXPIRED", 401);
        if (progressOnly) {
          publish({ needsConfirmation: false, message: "Registration is not submitted yet. Review your details, then tap Submit Registration to retry." });
          return false;
        }
        // Intent JSON contains local data; compare only in memory, never log or persist it.
        if (!plan || plan.token !== token || JSON.stringify(plan.intent) !== JSON.stringify(intent)) {
          plan = { token, intent: JSON.parse(JSON.stringify(intent)) as SubmissionIntent,
            agreementId: dependencies.newId(), submitId: dependencies.newId(),
            uploadIds: { photo2x2: dependencies.newId(), validId: dependencies.newId(), validIdBack: dependencies.newId() },
            documentIds: {} };
        }
        const active = plan;
        stage = "agreements"; publish({ phase: stage });
        if (!active.consentId) {
          const consent = await dependencies.api.agreements(token, { operationId: active.agreementId,
            policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true });
          if (!live()) return false; active.consentId = consent.consentId;
        }
        const consentId = active.consentId;
        if (!consentId) throw new ApiClientError("INVALID_RESPONSE");
        const phases = { photo2x2: "photo", validId: "id", validIdBack: "idBack" } as const;
        for (const slot of ["photo2x2", "validId", "validIdBack"] as const) {
          const image = active.intent.images[slot];
          if (!image) continue;
          stage = phases[slot]; publish({ phase: stage });
          if (active.documentIds[slot]) continue;
          // Wrap the local file read so a RegistrationImageError carries the slot
          // name for user-facing disambiguation (e.g. "2×2 photo" vs "valid ID").
          let blob: Blob;
          try {
            blob = await read(image);
          } catch (readError) {
            // Re-throw with a named message so the catch block below can display it.
            const slotLabel = slot === "photo2x2" ? "2×2 photo" : slot === "validIdBack" ? "ID back" : "ID front";
            throw new RegistrationImageError(
              `The selected ${slotLabel} could not be read. Go back to Step 5 and select it again.`
            );
          }
          if (!live()) return false;
          const document = await dependencies.api.upload(token, { consentId,
            operationId: active.uploadIds[slot], slot }, image, blob);
          if (!live()) return false;
          active.documentIds[slot] = document.documentId;
        }
        const { photo2x2, validId, validIdBack } = active.documentIds;
        if (!photo2x2 || !validId || (active.intent.images.validIdBack && !validIdBack)) throw new ApiClientError("INVALID_RESPONSE");
        stage = "submitting"; publish({ phase: stage });
        const receipt = await dependencies.api.submit(token, { operationId: active.submitId, consentId,
          photoDocumentId: photo2x2, validIdDocumentId: validId, profile: active.intent.profile,
          ...(active.intent.trialSlot ? { trialSlot: active.intent.trialSlot } : {}),
          ...(validIdBack ? { validIdBackDocumentId: validIdBack, documentVersion: 2 as const } : {}) });
        if (!live()) return false;
        plan = null; publish({ receipt, needsConfirmation: false, message: null }); return true;
      } catch (error) {
        if (!live()) return false;
        const code = error instanceof ApiClientError ? error.code : null;
        const uncertain = error instanceof ApiClientError && (["TIMEOUT", "NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code) || error.status >= 500);
        const limited = error instanceof ApiClientError && error.status === 429;
        const seconds = limited && /^\d+$/.test(error.retryAfter ?? "") ? Math.min(900, Math.max(1, Number(error.retryAfter))) : 60;
        if (code === "REGISTRATION_CONFLICT" && plan) {
          if (stage === "photo") plan.uploadIds.photo2x2 = dependencies.newId();
          else if (stage === "id") plan.uploadIds.validId = dependencies.newId();
          else if (stage === "idBack") plan.uploadIds.validIdBack = dependencies.newId();
          else plan = null;
        }
        if (code === "TRIAL_SLOT_UNAVAILABLE") plan = null;
        const message = error instanceof RegistrationImageError ? error.message : code === "REGISTRATION_EXPIRED" ?
          "Registration verification has expired. Return to account verification or contact the academy; your registration has not been confirmed." :
          code === "TRIAL_SLOT_UNAVAILABLE" ? "That trial schedule is no longer available. Choose another schedule." :
          code === "UPLOAD_INVALID" ? "An image did not pass validation. Choose a readable JPG or PNG that meets the limits." :
          code === "VALIDATION_ERROR" ? "Check your profile, birthday, guardian information and documents before retrying." :
          code === "REGISTRATION_CONFLICT" ? "Registration changed or an upload is still pending. Check progress, then retry; if it continues, review your files or contact the academy." :
          limited ? "Too many requests. Wait before trying again." : "Submission was not confirmed. Check your connection, then check registration progress.";
        const invalidImageSlot = error instanceof RegistrationImageError || code === "UPLOAD_INVALID"
          ? stage === "photo" ? "photo2x2" : stage === "id" ? "validId" : stage === "idBack" ? "validIdBack" : null : null;
        publish({ message, invalidImageSlot, errorCode: code, needsConfirmation: uncertain || code === "REGISTRATION_CONFLICT",
          blockedUntil: limited ? Date.now() + seconds * 1000 : 0 }); return false;
      } finally { if (live()) publish({ phase: "idle" }); }
    },
    /** Drop volatile intent and invalidate late callbacks; no server rollback or credential deletion. */
    cancel(): void { generation++; plan = null; publish({ phase: "idle", message: null, receipt: null, needsConfirmation: false, blockedUntil: 0, errorCode: null, invalidImageSlot: null }); },
  };
}
