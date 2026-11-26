import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: { apiUrl: "https://api.example.test/api/v1" } } } }));
// Same as other API-run mobile suites: the real SecureStore graph loads Expo's
// async-require setup, which requires Metro's __DEV__ global.
vi.mock("expo-secure-store", () => ({}));
import { ApiClientError } from "../../../mobile/lib/api.js";
import { createRegistrationApi } from "../../../mobile/lib/registration-api.js";
import { readRegistrationImage, type RegistrationImage } from "../../../mobile/lib/registration-image.js";
import { createSubmissionState, type SubmissionIntent } from "../../../mobile/features/registration/submission-state.js";
import { createSubmissionIntent } from "../../../mobile/features/registration/submission-draft.js";
import { createEmptyDraft } from "../../../mobile/features/registration/types.js";
import { computeAge, isFutureDate } from "../../../mobile/features/registration/validation.js";

const token = "A".repeat(43);
const id = "00000000-0000-4000-8000-000000000101";
const other = "00000000-0000-4000-8000-000000000102";
const receipt = { receiptId: id, status: "New" as const, submittedAt: "2026-11-07T12:00:00.000Z" };
const local: RegistrationImage = { uri: "file:///synthetic-picker/image.png", extension: "png", mimeType: "image/png", width: 400, height: 400, byteSize: 5120 };
const blob = new Blob([new Uint8Array(5120)], { type: "image/png" });
const intent: SubmissionIntent = { profile: { firstName: "Synthetic", surname: "Applicant", gender: "female", dateOfBirth: "2000-01-01",
  mobile: "9175550100", houseAndLot: "Fixture", barangay: "Fixture", municipality: "Taguig", province: "Metro Manila", validIdType: "school-id" },
  images: { photo2x2: local, validId: { ...local, uri: "file:///synthetic-picker/id.png" } } };
function harness() {
  let n = 0;
  const api = {
    current: vi.fn<ReturnType<typeof createRegistrationApi>["current"]>().mockResolvedValue({ next: "complete-profile", verified: true }),
    agreements: vi.fn<ReturnType<typeof createRegistrationApi>["agreements"]>().mockResolvedValue({ consentId: id, acceptedAt: receipt.submittedAt }),
    upload: vi.fn<ReturnType<typeof createRegistrationApi>["upload"]>().mockImplementation(async (_token, input) => ({ documentId: input.slot === "photo2x2" ? id : other, slot: input.slot, state: "Ready" })),
    submit: vi.fn<ReturnType<typeof createRegistrationApi>["submit"]>().mockResolvedValue(receipt),
  };
  const readImage = vi.fn(async () => blob);
  const state = createSubmissionState({ api, readImage, newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}` });
  return { state, api, readImage };
}
afterEach(() => vi.useRealTimers());

describe("native registration submission transport and ordered recovery", () => {
  it("uploads the back separately and submits the new document version", async () => {
    const { state, api } = harness();
    const backId = "00000000-0000-4000-8000-000000000099";
    api.upload.mockImplementation(async (_token, input) => ({
      documentId: input.slot === "validIdBack" ? backId : input.slot === "photo2x2" ? id : other,
      slot: input.slot, state: "Ready",
    }));
    expect(await state.submit(token, { ...intent, images: { ...intent.images, validIdBack: local } })).toBe(true);
    expect(api.upload.mock.calls.map(call => call[1].slot)).toEqual(["photo2x2", "validId", "validIdBack"]);
    expect(api.submit.mock.calls[0]![1]).toMatchObject({ validIdBackDocumentId: backId, documentVersion: 2 });
  });

  it("identifies a rejected back image without clearing the successful front", async () => {
    const { state, api } = harness();
    api.upload.mockImplementation(async (_token, input) => {
      if (input.slot === "validIdBack") throw new ApiClientError("UPLOAD_INVALID", 400);
      return { documentId: input.slot === "photo2x2" ? id : other, slot: input.slot, state: "Ready" };
    });
    expect(await state.submit(token, { ...intent, images: { ...intent.images, validIdBack: local } })).toBe(false);
    expect(state.getSnapshot().invalidImageSlot).toBe("validIdBack");
    expect(api.submit).not.toHaveBeenCalled();
  });
  it("sends raw blobs and registration-only headers, projects server receipts and leaks no local URI", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({ consentId: id, acceptedAt: receipt.submittedAt, secret: "ignored" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ documentId: id, slot: "photo2x2", state: "Ready", objectKey: "private" })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...receipt, profile: "private" })));
    const api = createRegistrationApi({ baseUrl: () => "https://api.example.test/api/v1", fetch: transport });
    expect(await api.agreements(token, { operationId: id, policyVersion: "registration-2026-11-06", waiver: true, fitness: true, terms: true }))
      .toEqual({ consentId: id, acceptedAt: receipt.submittedAt });
    expect(await api.upload(token, { operationId: other, consentId: id, slot: "photo2x2" }, local, blob))
      .toEqual({ documentId: id, slot: "photo2x2", state: "Ready" });
    expect(transport.mock.calls[1]![1]!.body).toBe(blob);
    expect(transport.mock.calls[1]![1]!.headers).toMatchObject({ "Content-Type": "image/png", "X-Registration-Token": token,
      "X-Registration-Consent-Id": id, "X-Registration-Operation-Id": other, "X-File-Extension": "png" });
    expect(transport.mock.calls[1]![1]!.headers).not.toHaveProperty("Authorization");
    expect(transport.mock.calls[1]![1]!.credentials).toBe("omit");
    expect(JSON.stringify(transport.mock.calls)).not.toContain("synthetic-picker");
    expect(await api.submit(token, { operationId: other, consentId: id, photoDocumentId: id, validIdDocumentId: other, profile: intent.profile })).toEqual(receipt);
  });

  it("orders consent before image reads/uploads, suppresses double submit and clears intent after success", async () => {
    const { state, api, readImage } = harness();
    const first = state.submit(token, intent);
    expect(await state.submit(token, intent)).toBe(false);
    expect(await first).toBe(true);
    expect(api.agreements.mock.invocationCallOrder[0]).toBeLessThan(readImage.mock.invocationCallOrder[0]!);
    expect(api.upload.mock.calls.map(call => call[1].slot)).toEqual(["photo2x2", "validId"]);
    expect(api.submit).toHaveBeenCalledTimes(1); expect(state.getSnapshot().receipt).toEqual(receipt);
    expect(JSON.stringify(state.getSnapshot())).not.toContain("synthetic-picker");
    expect(api.submit.mock.calls[0]![1]).not.toHaveProperty("images");
  });

  it.each(["photo2x2", "validId"] as const)("identifies the rejected %s upload", async slot => {
    const { state, api } = harness();
    api.upload.mockImplementation(async (_token, input) => {
      if (input.slot === slot) throw new ApiClientError("UPLOAD_INVALID", 400);
      return { documentId: id, slot: input.slot, state: "Ready" };
    });
    expect(await state.submit(token, intent)).toBe(false);
    expect(state.getSnapshot()).toMatchObject({ invalidImageSlot: slot, needsConfirmation: false });
    expect(api.submit).not.toHaveBeenCalled();
  });

  it("requires progress-only confirmation after an uncertain upload, then reuses its operation on explicit retry", async () => {
    const { state, api } = harness();
    api.upload.mockRejectedValueOnce(new ApiClientError("TIMEOUT"));
    expect(await state.submit(token, intent)).toBe(false);
    const operation = api.upload.mock.calls[0]![1].operationId;
    expect(state.getSnapshot().needsConfirmation).toBe(true);
    expect(await state.submit(token, intent)).toBe(false);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(await state.submit(token, intent)).toBe(true);
    expect(api.upload.mock.calls[1]![1].operationId).toBe(operation);
    expect(api.agreements).toHaveBeenCalledTimes(1);
  });

  it("recovers a lost final response from current without resubmitting or inventing local success", async () => {
    const { state, api } = harness();
    api.submit.mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"));
    expect(await state.submit(token, intent)).toBe(false); expect(state.getSnapshot().receipt).toBeNull();
    api.current.mockResolvedValueOnce({ next: "await-assessment", verified: true, receipt });
    expect(await state.submit(token, intent)).toBe(true);
    expect(state.getSnapshot().receipt).toEqual(receipt); expect(api.submit).toHaveBeenCalledTimes(1);
  });

  it("keeps a successful photo when the ID attempt conflicts and rotates only the failed upload", async () => {
    const { state, api } = harness();
    api.upload.mockResolvedValueOnce({ documentId: id, slot: "photo2x2", state: "Ready" })
      .mockRejectedValueOnce(new ApiClientError("REGISTRATION_CONFLICT", 409));
    expect(await state.submit(token, intent)).toBe(false);
    const previousIdOperation = api.upload.mock.calls[1]![1].operationId;
    expect(await state.submit(token, intent)).toBe(false);
    expect(await state.submit(token, intent)).toBe(true);
    expect(api.upload.mock.calls.filter(call => call[1].slot === "photo2x2")).toHaveLength(1);
    expect(api.upload.mock.calls[2]![1].operationId).not.toBe(previousIdOperation);
  });

  it("drops late callbacks after cancellation and respects server Retry-After without mutation replay", async () => {
    const { state, api } = harness();
    let resolve!: (value: Awaited<ReturnType<typeof api.current>>) => void;
    api.current.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const pending = state.submit(token, intent); state.cancel(); resolve({ next: "complete-profile", verified: true });
    expect(await pending).toBe(false); expect(api.agreements).not.toHaveBeenCalled();
    vi.useFakeTimers();
    api.agreements.mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "2"));
    expect(await state.submit(token, intent)).toBe(false);
    const calls = api.current.mock.calls.length;
    expect(await state.submit(token, intent)).toBe(false); expect(api.current).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(2100);
    expect(await state.submit(token, intent)).toBe(true);
  });

  it("projects credentials-free drafts, omits adult guardian data and uses Manila birthday boundaries", () => {
    const draft = { ...createEmptyDraft(), ...intent.profile, middleName: intent.profile.middleName ?? "", gender: "female" as const, email: "private@example.test", password: "Never-send1!",
      uploads: { ...intent.images, validIdBack: local },
      trialSlot: { id, version: 1, startsAt: "2026-12-01T01:00:00.000Z", endsAt: "2026-12-01T02:30:00.000Z",
        capacity: 10, remaining: 10, active: true, timezone: "Asia/Manila" as const },
      consents: { waiver: true, fitness: true, terms: true }, guardian: { name: "Synthetic Guardian", relationship: "parent" as const, occupation: "Fixture", contact: "9175550101" } };
    const projected = createSubmissionIntent(draft);
    expect(projected.profile).not.toHaveProperty("guardian"); expect(projected).not.toHaveProperty("password");
    expect(projected.profile).not.toHaveProperty("email");
    expect(computeAge("2008-11-08", new Date("2026-11-07T15:59:59Z"))).toBe(17);
    expect(computeAge("2008-11-08", new Date("2026-11-07T16:00:00Z"))).toBe(18);
    expect(isFutureDate("2026-11-08", new Date("2026-11-07T16:00:00Z"))).toBe(false);
    expect(() => createSubmissionIntent({ ...draft, consents: { waiver: false, fitness: true, terms: true } })).toThrow();
    expect(() => createSubmissionIntent({ ...draft, uploads: { ...draft.uploads, validIdBack: null } })).toThrow();
    expect(() => createSubmissionIntent({ ...draft, trialSlot: null })).toThrow();
    expect(projected.trialSlot).toEqual({ id, version: 1 });
  });

  it("reads only local binary images and rejects changed sizes or remote URLs", async () => {
    const reader = vi.fn<typeof fetch>().mockResolvedValue(new Response(blob));
    expect((await readRegistrationImage(local, reader)).size).toBe(5120);
    await expect(readRegistrationImage({ ...local, uri: "https://example.test/id.png" }, reader)).rejects.toThrow();
    expect(reader).toHaveBeenCalledTimes(1);
    reader.mockResolvedValueOnce(new Response(new Blob([new Uint8Array(5121)])));
    await expect(readRegistrationImage(local, reader)).rejects.toThrow("Select it again");
  });
});
