import { api } from "./api";
import { parseAbsenceEvidence } from "./absence-api";
import { readRegistrationImage, type RegistrationImage } from "./registration-image";

/** Current own attendance version and immutable evidence operation; no arbitrary owner/key/URL input. */
export type AbsenceUploadIntent = Readonly<{ attendanceId: string; operationId: string; attendanceVersion: number }>;
/** Native selected-file transport reusing the existing local binary reader and authenticated bounded client. */
export const absenceEvidenceApi = {
  upload: async (intent: AbsenceUploadIntent, image: RegistrationImage) => parseAbsenceEvidence(await api.request(
    `/student/attendance/${intent.attendanceId}/evidence`, "POST", undefined, true, { ...intent, blob: await readRegistrationImage(image), mimeType: image.mimeType, extension: image.extension })),
  status: async (intent: AbsenceUploadIntent) => parseAbsenceEvidence(await api.request(
    `/student/attendance/${intent.attendanceId}/evidence/operations/${intent.operationId}?version=${intent.attendanceVersion}`, "GET")),
  remove: async (intent: AbsenceUploadIntent) => parseAbsenceEvidence(await api.request(
    `/student/attendance/${intent.attendanceId}/evidence/operations/${intent.operationId}/remove`, "POST", { expectedAttendanceVersion: intent.attendanceVersion })),
};
