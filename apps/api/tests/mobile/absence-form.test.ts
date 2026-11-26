import { describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} })); vi.mock("expo-secure-store", () => ({}));
import type { AbsenceSubmissionReceipt, OwnAbsenceRequestDetail, OwnAttendanceSession } from "@oak/shared";
import { createAbsenceFormState, type AbsenceFormGateway } from "../../../mobile/features/attendance/absence-form-state.js";
import { ApiClientError, createApiClient } from "../../../mobile/lib/api.js";
import { parseAbsenceDetail, parseAbsenceReceipt } from "../../../mobile/lib/absence-api.js";
import { RegistrationImageError } from "../../../mobile/lib/registration-image.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const user = id(1), attendance = id(2), submittedAt = "2026-11-14T01:00:00.000Z";
const row: OwnAttendanceSession = { assignmentId: id(3), sessionId: id(4), startsAt: "2026-11-13T01:00:00.000Z", endsAt: "2026-11-13T02:00:00.000Z",
  timezone: "Asia/Manila", trainingKind: "module-1-group", program: null, coachName: "Synthetic Coach", areaName: "Synthetic Area",
  attendanceId: attendance, attendanceVersion: 1, mark: "Absent", request: null, medicalCreditState: null };
const image = { uri: "file:///synthetic-local-only.png", mimeType: "image/png" as const, extension: "png" as const, byteSize: 5120, width: 400, height: 400 };
const receipt = (operationId: string): AbsenceSubmissionReceipt => ({ studentId: user, attendanceId: attendance, operationId, requestId: id(5), attendanceVersion: 1, version: 1, state: "Pending", submittedAt });
const detail = (): OwnAbsenceRequestDetail => {
  const request = { id: id(5), version: 1, state: "Pending" as const, explanation: "Synthetic reason", createdAt: submittedAt, supersededAt: null, evidence: null, decision: null };
  return { studentId: user, attendanceId: attendance, retrievedAt: submittedAt, attendanceVersion: 1, mark: "Absent", request, history: [request], nextCursor: null };
};
function fake() {
  const gateway = {
    submit: vi.fn<AbsenceFormGateway["submit"]>().mockImplementation(async (_user, _attendance, request) => receipt(request.operationId)),
    operation: vi.fn<AbsenceFormGateway["operation"]>().mockImplementation(async (_user, _attendance, operationId) => receipt(operationId)),
    detail: vi.fn<AbsenceFormGateway["detail"]>().mockResolvedValue(detail()),
    upload: vi.fn<AbsenceFormGateway["upload"]>().mockResolvedValue({ evidenceId: id(8), state: "Ready" }),
    status: vi.fn<AbsenceFormGateway["status"]>().mockResolvedValue({ evidenceId: id(8), state: "Ready" }),
    remove: vi.fn<AbsenceFormGateway["remove"]>().mockResolvedValue({ evidenceId: id(8), state: "CleanupPending" }),
  };
  let count = 20; const next = () => id(count++); return { gateway, next };
}
describe("own absence draft privacy and original-intent recovery", () => {
  it("requires text, bounds the counter and submits without an image or balance authority", async () => {
    const { gateway, next } = fake(); const state = createAbsenceFormState(user, row, gateway, next);
    await state.submit(); expect(gateway.submit).not.toHaveBeenCalled(); expect(state.getSnapshot().error).toContain("explanation");
    state.text("a".repeat(501)); expect(state.getSnapshot().text).toBe(""); state.text(" Synthetic own reason "); await state.submit();
    expect(gateway.submit.mock.calls[0]?.[2]).toEqual({ operationId: id(20), expectedAttendanceVersion: 1, explanation: "Synthetic own reason" });
    expect(state.getSnapshot()).toMatchObject({ receipt: { state: "Pending" }, text: "", busy: null });
  });
  it("coalesces a submission, freezes uncertain text and retries the original immutable operation", async () => {
    const { gateway, next } = fake(); gateway.submit.mockRejectedValueOnce(new ApiClientError("TIMEOUT"));
    const state = createAbsenceFormState(user, row, gateway, next); state.text("Original own reason");
    const first = state.submit(); expect(state.submit()).toBe(first); await first;
    state.text("Changed"); expect(state.getSnapshot().text).toBe("Original own reason"); await state.submit();
    expect(gateway.submit.mock.calls[0]?.[2]).toBe(gateway.submit.mock.calls[1]?.[2]); expect(state.getSnapshot().unknownSubmit).toBe(false);
  });
  it("recovers an original receipt without resubmitting and never treats not-found as a new intent", async () => {
    const { gateway, next } = fake(); gateway.submit.mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"));
    gateway.operation.mockRejectedValueOnce(new ApiClientError("ATTENDANCE_CONFLICT", 409));
    const state = createAbsenceFormState(user, row, gateway, next); state.text("Synthetic reason"); await state.submit(); await state.recoverSubmit();
    expect(state.getSnapshot().unknownSubmit).toBe(true); state.text("Replacement"); expect(state.getSnapshot().text).toBe("Synthetic reason");
    await state.recoverSubmit(); expect(state.getSnapshot().receipt?.operationId).toBe(id(20)); expect(gateway.submit).toHaveBeenCalledTimes(1);
  });
  it("prevents a selected-but-unuploaded image from silently being omitted", async () => {
    const { gateway, next } = fake(); const state = createAbsenceFormState(user, row, gateway, next);
    state.text("Synthetic reason"); state.select(image); await state.submit(); expect(gateway.submit).not.toHaveBeenCalled();
    await state.upload(); await state.submit(); expect(gateway.submit.mock.calls[0]?.[2].evidenceId).toBe(id(8));
  });
  it("retains the original unknown upload, resolves Ready and supports explicit removal/cleanup without attaching it", async () => {
    const { gateway, next } = fake(); gateway.upload.mockRejectedValueOnce(new ApiClientError("TIMEOUT"));
    const state = createAbsenceFormState(user, row, gateway, next); state.text("Synthetic reason"); state.select(image); await state.upload();
    state.select({ ...image, uri: "file:///replacement.png" }); expect(state.getSnapshot().image?.uri).toBe(image.uri);
    await state.recoverUpload(); expect(state.getSnapshot().evidence?.state).toBe("Ready"); await state.remove();
    expect(state.getSnapshot()).toMatchObject({ image: null, evidence: { state: "CleanupPending" }, unknownUpload: false });
    await state.submit(); expect(gateway.submit.mock.calls[0]?.[2].evidenceId).toBeUndefined();
    expect(gateway.status.mock.calls[0]?.[0]).toEqual(gateway.upload.mock.calls[0]?.[0]);
  });
  it("honors Retry-After without polling and retains safe input for explicit retry", async () => {
    const { gateway, next } = fake(); let clock = 1000; gateway.submit.mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "2"));
    const state = createAbsenceFormState(user, row, gateway, next, () => clock); state.text("Synthetic reason"); await state.submit(); await state.submit();
    expect(gateway.submit).toHaveBeenCalledTimes(1); expect(state.getSnapshot().text).toBe("Synthetic reason");
    clock = 3001; expect(gateway.submit).toHaveBeenCalledTimes(1); await state.submit(); expect(state.getSnapshot().receipt).not.toBeNull();
  });
  it("keeps a local unreadable-file failure editable rather than inventing an uncertain server upload", async () => {
    const { gateway, next } = fake(); gateway.upload.mockRejectedValueOnce(new RegistrationImageError());
    const state = createAbsenceFormState(user, row, gateway, next); state.select(image); await state.upload();
    expect(state.getSnapshot().unknownUpload).toBe(false); await state.remove(); expect(gateway.remove).not.toHaveBeenCalled();
    expect(state.getSnapshot().image).toBeNull();
  });
  it("clears private input on denial and discards late replies after account unmount", async () => {
    const { gateway, next } = fake(); gateway.submit.mockRejectedValueOnce(new ApiClientError("FORBIDDEN", 403));
    const state = createAbsenceFormState(user, row, gateway, next); state.text("Synthetic reason"); await state.submit();
    expect(state.getSnapshot()).toMatchObject({ text: "", image: null, blocked: true });
    let resolve!: (value: AbsenceSubmissionReceipt) => void; gateway.submit.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const other = createAbsenceFormState(user, row, gateway, next); other.text("Another own reason"); const pending = other.submit(); await Promise.resolve(); other.dispose();
    resolve(receipt(id(21))); await pending; expect(other.getSnapshot()).toMatchObject({ receipt: null, text: "", image: null, detail: null });
  });
  it("loads bounded history without initial idle renewal and prevents stale-source resubmission", async () => {
    const { gateway, next } = fake(); const rejected = { ...row, request: { id: id(5), version: 1, state: "Rejected" as const } };
    const state = createAbsenceFormState(user, rejected, gateway, next); await state.history();
    expect(gateway.detail.mock.calls[0]?.[4]).toBe(false); state.text("Revised reason"); await state.submit();
    expect(gateway.submit).not.toHaveBeenCalled(); expect(state.getSnapshot().error).toContain("changed");
  });
});
describe("own absence parsers and binary transport", () => {
  it("curates own text/history and rejects identity/state/evidence corruption", () => {
    expect(parseAbsenceDetail({ ...detail(), privateActor: "ignored" }, user, attendance, id(5))).toEqual(detail());
    expect(parseAbsenceDetail({ ...detail(), mark: "Present", medicalCreditState: "Redeemed" }, user, attendance, id(5)).medicalCreditState).toBe("Redeemed");
    expect(parseAbsenceReceipt({ ...receipt(id(20)), privateHash: "ignored" }, user, attendance, id(20))).toEqual(receipt(id(20)));
    for (const patch of [{ studentId: id(9) }, { attendanceId: id(9) }, { history: [detail().request, detail().request] },
      { request: { ...detail().request, state: "Approved", decision: null } }]) expect(() => parseAbsenceDetail({ ...detail(), ...patch }, user, attendance, id(5))).toThrow();
  });
  it("allows only the exact authenticated evidence binary POST and intent headers", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify({ evidenceId: id(8), state: "Ready" })));
    const client = createApiClient({ baseUrl: () => "https://example.test/api/v1", readToken: async () => "synthetic-token", fetch: fetcher });
    const binary = { blob: new Blob([new Uint8Array(5120)]), mimeType: "image/png" as const, extension: "png" as const, attendanceId: attendance, attendanceVersion: 1, operationId: id(20) };
    await client.request(`/student/attendance/${attendance}/evidence`, "POST", undefined, true, binary);
    expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ "X-Evidence-Operation-Id": id(20), "X-Attendance-Version": "1", Authorization: "Bearer synthetic-token" });
    await expect(client.request(`/student/attendance/${id(9)}/evidence`, "POST", undefined, true, binary)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(client.request(`/student/attendance/${attendance}/evidence`, "POST", undefined, false, binary)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
