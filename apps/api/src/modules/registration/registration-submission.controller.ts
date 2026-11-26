import express, { type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import type { RegistrationAgreementsRequest, RegistrationAgreementsResponse, RegistrationReceipt,
  RegistrationSubmitRequest, RegistrationDocumentResponse } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";
import { IMAGE_LIMITS, type ImageInput } from "../documents/image-validation.js";
import type { RegistrationUpload } from "../documents/registration-documents.service.js";
import { readRegistrationHeader, readRegistrationToken, validateRegistrationBoundary } from "./registration.controller.js";
import { registrationAgreementsSchema, registrationDocumentParamsSchema, registrationSubmitSchema } from "./registration.schemas.js";

/** Trusted consent/finalize seam; never derive a backend from request data. */
export type RegistrationSubmissionOperations = Readonly<{
  agreements: (token: string, input: RegistrationAgreementsRequest) => Promise<RegistrationAgreementsResponse>;
  submit: (token: string, input: RegistrationSubmitRequest) => Promise<RegistrationReceipt>;
}>;

/** Trusted binary-upload seam with authorization before buffering and recheck inside upload. */
export type RegistrationDocumentOperations = Readonly<{
  authorizeUpload: (token: string, input: RegistrationUpload) => Promise<void>;
  upload: (token: string, input: RegistrationUpload, content: ImageInput) => Promise<RegistrationDocumentResponse>;
}>;

const uuid = z.string().uuid().transform(value => value.toLowerCase());
const headers = z.object({ operationId: uuid, consentId: uuid, extension: z.enum(["png", "jpg", "jpeg"]),
  mime: z.enum(["image/png", "image/jpeg"]) }).strict();

function binaryInput(req: Request) {
  validateRegistrationBoundary(req, true);
  const token = readRegistrationToken(req);
  const slot = registrationDocumentParamsSchema.parse(req.params).slot;
  const meta = headers.parse({ operationId: readRegistrationHeader(req, "x-registration-operation-id"),
    consentId: readRegistrationHeader(req, "x-registration-consent-id"), extension: readRegistrationHeader(req, "x-file-extension"),
    mime: readRegistrationHeader(req, "content-type")?.toLowerCase() });
  if ((meta.mime === "image/png") !== (meta.extension === "png")) throw new ApiError("UPLOAD_INVALID");
  const encodings = req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "content-encoding").length;
  if (encodings && (encodings !== 1 || readRegistrationHeader(req, "content-encoding")?.toLowerCase() !== "identity")) throw new ApiError("UPLOAD_INVALID");
  const lengths = req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "content-length").length;
  const length = readRegistrationHeader(req, "content-length");
  let declaredByteSize: number | undefined;
  if (lengths) {
    if (lengths !== 1 || !length || !/^\d{1,10}$/.test(length)) throw new ApiError("VALIDATION_ERROR");
    declaredByteSize = Number(length);
    if (declaredByteSize < IMAGE_LIMITS.minBytes) throw new ApiError("UPLOAD_INVALID");
  }
  return { token, input: { operationId: meta.operationId, consentId: meta.consentId, slot },
    mimeType: meta.mime, fileName: `upload.${meta.extension}`, declaredByteSize };
}

/**
 * Build protected agreements, bounded binary-upload and final-submission handlers.
 * @param getSubmission Application-local lazy restricted consent/finalize loader.
 * @param getDocuments Application-local lazy private Storage/restricted staging loader.
 * @returns Explicit safe JSON projections; no cookie, key, signed URL or proof echo.
 * @remarks Existing global JSON parser stays 10 KiB. Raw parsing is route-local, max 5 MiB,
 * without inflation and with a 30-second body-read deadline; verified consent is checked
 * before buffering. At most two uploads
 * per app instance include preflight/parser/decoder/Storage work; capacity releases only
 * when work settles, even if the client disconnects. No automatic request replay.
 */
export function createRegistrationSubmissionControllers(
  getSubmission: () => Promise<RegistrationSubmissionOperations>,
  getDocuments: () => Promise<RegistrationDocumentOperations>,
) {
  const raw = express.raw({ type: ["image/png", "image/jpeg"], limit: IMAGE_LIMITS.maxBytes, inflate: false });
  let uploads = 0;
  function readBytes(req: Request, res: Response): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new ApiError("INTERNAL_ERROR")); req.destroy(); }, 30_000);
      try {
        raw(req, res, (error?: unknown) => { clearTimeout(timer); if (error) reject(error); else resolve(); });
      } catch (error) { clearTimeout(timer); reject(error); }
    });
  }
  function json(status: number, work: (req: Request, token: string) => Promise<unknown>): RequestHandler {
    return (req, res, next) => {
      void (async () => {
        validateRegistrationBoundary(req);
        const token = readRegistrationToken(req);
        if (!req.is("application/json")) throw new ApiError("VALIDATION_ERROR");
        res.status(status).json(await work(req, token));
      })().catch(next);
    };
  }
  const upload: RequestHandler = (req, res, next) => {
    void (async () => {
      const meta = binaryInput(req);
      if (uploads >= 2) { res.setHeader("Retry-After", "2"); throw new ApiError("RATE_LIMITED"); }
      uploads++;
      try {
        if (meta.declaredByteSize !== undefined && meta.declaredByteSize > IMAGE_LIMITS.maxBytes) {
          // body-parser/lib/read.js drains an over-limit request before forwarding 413.
          // An immediate header-only rejection caused read ECONNRESET on Windows while
          // clients were still sending. This length is rejected without buffering;
          // the shared 30-second deadline also bounds draining. No DB/provider work occurs.
          await readBytes(req, res);
          throw new ApiError("PAYLOAD_TOO_LARGE");
        }
        const service = await getDocuments();
        await service.authorizeUpload(meta.token, meta.input);
        if (req.aborted) throw new ApiError("UPLOAD_INVALID");
        await readBytes(req, res);
        if (req.aborted || !Buffer.isBuffer(req.body)) throw new ApiError("UPLOAD_INVALID");
        const result = await service.upload(meta.token, meta.input, { bytes: req.body, mimeType: meta.mimeType,
          fileName: meta.fileName, ...(meta.declaredByteSize === undefined ? {} : { declaredByteSize: meta.declaredByteSize }) });
        if (!res.destroyed) res.status(201).json({ documentId: result.documentId, slot: result.slot, state: "Ready" });
      } finally { uploads--; }
    })().catch((error: unknown) => { if (!res.destroyed) next(error); });
  };
  return {
    /** POST approved agreements only; response contains no profile or file data. */
    agreements: json(200, async (req, token) => {
      const input = registrationAgreementsSchema.parse(req.body);
      const result = await (await getSubmission()).agreements(token, input);
      return { consentId: result.consentId, acceptedAt: result.acceptedAt };
    }),
    /** PUT actual JPEG/PNG bytes into a validated slot; never JSON/base64 or arbitrary keys. */
    upload,
    /** POST complete input, returning the stable original receipt without activation/login. */
    submit: json(201, async (req, token) => {
      const input = registrationSubmitSchema.parse(req.body);
      const result = await (await getSubmission()).submit(token, input);
      return { receiptId: result.receiptId, status: result.status, submittedAt: result.submittedAt };
    }),
  };
}
