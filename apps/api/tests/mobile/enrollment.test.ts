import { describe, expect, it, vi } from "vitest";
vi.mock("expo-constants", () => ({ default: {} }));
vi.mock("expo-secure-store", () => ({}));
import { ApiClientError, createApiClient } from "../../../mobile/lib/api.js";
import { createEnrollmentApi, parseEnrollmentCatalog, parseEnrollmentCheckout, parseEnrollmentHistory, parseEnrollmentPayment } from "../../../mobile/lib/enrollment-api.js";
import { createTrainingState, type TrainingGateway } from "../../../mobile/features/training/training-state.js";
import { matchesPaymentDestination } from "../../../mobile/features/training/destination-match.js";
import { offersForFormat, offerTrainingTitle } from "../../../mobile/features/training/offer-presentation.js";

const alice = "00000000-0000-4000-8000-000000000001";
const bob = "00000000-0000-4000-8000-000000000002";
const offerId = "00000000-0000-4000-8000-000000000003";
const checkoutId = "00000000-0000-4000-8000-000000000004";
const paymentId = "00000000-0000-4000-8000-000000000005";
const operation = "00000000-0000-4000-8000-000000000006";
const destination = { mode: "synthetic" as const,
  gcash: { payeeName: "Synthetic Payee", assetVersion: "a".repeat(64) },
  qrPh: { payeeName: "Synthetic Payee", assetVersion: "b".repeat(64) } };
const terms = { offerCode: "MODULE_1_GROUP" as const, studentType: "newly-white-belt" as const, amountDueCentavos: 649900,
  currency: "PHP" as const, includesUniform: true, paidSessions: 8 as const, bonusSessions: 2 as const, classMinutes: 90 as const };
const offer = { ...terms, id: offerId, version: 1, enabled: true };
const catalog = { studentId: alice, offers: [offer], destination };
const checkout = { ...terms, id: checkoutId, frequency: 2 as const, availability: "weekday" as const, program: null,
  destination, createdAt: "2026-11-09T04:00:00.000Z" };
const receipt = { id: paymentId, checkoutId, status: "Pending" as const, version: 1, method: "gcash" as const,
  amountSentCentavos: 649900, reference: "SYNTHETIC-1", createdAt: "2026-11-09T04:00:01.000Z", decidedAt: null, reason: null };
const choices = { offerId, offerVersion: 1, frequency: 2 as const, availability: "weekday" as const };
const claim = { method: "gcash" as const, amountSentCentavos: 649900, reference: "SYNTHETIC-1" };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function gateway() {
  return { catalog: vi.fn<TrainingGateway["catalog"]>().mockResolvedValue(catalog),
    checkout: vi.fn<TrainingGateway["checkout"]>().mockResolvedValue(checkout),
    submit: vi.fn<TrainingGateway["submit"]>().mockResolvedValue(receipt),
    history: vi.fn<TrainingGateway["history"]>().mockResolvedValue({ studentId: alice, items: [], nextCursor: null }) };
}

describe("own enrollment response validation", () => {
  it("accepts all four Experienced choices and keeps enabled Group/private packages separate",()=>{
    const rows=[
      {offerCode:"EXPERIENCED_GROUP_UNIFORM",includesUniform:true,classMinutes:90,amountDueCentavos:550000},
      {offerCode:"EXPERIENCED_GROUP_NO_UNIFORM",includesUniform:false,classMinutes:90,amountDueCentavos:399900},
      {offerCode:"EXPERIENCED_ELITE_UNIFORM",includesUniform:true,classMinutes:60,amountDueCentavos:600000},
      {offerCode:"EXPERIENCED_ELITE_NO_UNIFORM",includesUniform:false,classMinutes:60,amountDueCentavos:399900},
    ].map((row,index)=>({...offer,...row,studentType:"experienced",id:`00000000-0000-4000-8000-${String(index+10).padStart(12,"0")}`}));
    const parsed=parseEnrollmentCatalog({...catalog,offers:rows},alice);
    expect(offersForFormat(parsed.offers,"GROUP").map(o=>o.offerCode)).toEqual(rows.slice(0,2).map(o=>o.offerCode));
    expect(offersForFormat(parsed.offers,"ELITE").map(o=>o.offerCode)).toEqual(rows.slice(2).map(o=>o.offerCode));
    expect(offersForFormat([{...parsed.offers[2]!,enabled:false}],"ELITE")).toEqual([]);
    expect(offersForFormat([offer],"ELITE")).toEqual([]);
    expect(offerTrainingTitle("EXPERIENCED_ELITE_RENEWAL")).toBe("Elite Training");
    expect(offerTrainingTitle("MODULE_2_GROUP_RENEWAL")).toBe("Module 2");
    expect(()=>parseEnrollmentCatalog({...catalog,offers:[...rows,rows[0]]},alice)).toThrow(ApiClientError);
  });
  it("accepts Elite's frozen one-hour terms and refuses mismatched type, uniform or Group duration", () => {
    const elite={...offer,offerCode:"EXPERIENCED_ELITE_NO_UNIFORM",studentType:"experienced",includesUniform:false,classMinutes:60,amountDueCentavos:399900};
    expect(parseEnrollmentCatalog({...catalog,offers:[elite]},alice).offers[0]).toEqual(elite);
    const frozen={...checkout,...elite,program:"mixed"};
    expect(parseEnrollmentCheckout({studentId:alice,checkout:frozen},alice)).toMatchObject({offerCode:elite.offerCode,classMinutes:60,program:"mixed"});
    for(const patch of [{classMinutes:90},{includesUniform:true},{studentType:"newly-white-belt"}])expect(()=>parseEnrollmentCatalog({...catalog,offers:[{...elite,...patch}]},alice)).toThrow(ApiClientError);
    expect(()=>parseEnrollmentCatalog({...catalog,offers:[{...offer,classMinutes:60}]},alice)).toThrow(ApiClientError);
  });
  it("allowlists current-account catalog, checkout, receipt and history fields", () => {
    expect(parseEnrollmentCatalog({ ...catalog, private: "discard" }, alice)).toEqual(catalog);
    expect(parseEnrollmentCheckout({ studentId: alice, checkout: { ...checkout, payloadHash: "discard" } }, alice)).toEqual(checkout);
    expect(parseEnrollmentPayment({ studentId: alice, payment: { ...receipt, decisionHash: "discard" } }, alice, checkoutId)).toEqual(receipt);
    expect(parseEnrollmentHistory({ studentId: alice, items: [receipt], nextCursor: null }, alice).items).toEqual([receipt]);
  });
  it.each([null, { ...catalog, studentId: bob }, { ...catalog, offers: [{ ...offer, amountDueCentavos: 1.5 }] },
    { ...catalog, offers: [{ ...offer, paidSessions: 10 }] }, { ...catalog, offers: [{ ...offer, studentType: "experienced" }] },
    { ...catalog, destination: { ...destination, gcash: { payeeName: "Synthetic", assetVersion: "invalid" } } },
    { ...catalog, offers: [offer, offer] },
  ])("rejects malformed/foreign/inconsistent catalog %#", value => {
    expect(() => parseEnrollmentCatalog(value, alice)).toThrow(ApiClientError);
  });
  it("rejects foreign checkouts, forged terminal states, amounts, dates and cursors", () => {
    expect(() => parseEnrollmentCheckout({ studentId: bob, checkout }, alice)).toThrow();
    expect(() => parseEnrollmentCheckout({ studentId: alice, checkout: { ...checkout, program: "mixed" } }, alice)).toThrow();
    for (const bad of [{ ...receipt, amountSentCentavos: -1 }, { ...receipt, status: "Confirmed" },
      { ...receipt, createdAt: "2026-02-30T00:00:00.000Z" }, { ...receipt, reference: " bad " }]) {
      expect(() => parseEnrollmentPayment({ studentId: alice, payment: bad }, alice, checkoutId)).toThrow();
    }
    expect(() => parseEnrollmentPayment({ studentId: alice, payment: receipt }, alice, bob)).toThrow();
    expect(() => parseEnrollmentHistory({ studentId: alice, items: [receipt], nextCursor: bob }, alice)).toThrow();
  });
  it("shows QR only when both exact bundle fingerprints/payees match and demo is development-only", () => {
    expect(matchesPaymentDestination(destination, destination, true)).toBe(true);
    expect(matchesPaymentDestination(destination, destination, false)).toBe(false);
    expect(matchesPaymentDestination(null, destination, true)).toBe(false);
    expect(matchesPaymentDestination({ ...destination, gcash: { ...destination.gcash, assetVersion: "f".repeat(64) } }, destination, true)).toBe(false);
    expect(matchesPaymentDestination({ ...destination, qrPh: { ...destination.qrPh, payeeName: "Changed" } }, destination, true)).toBe(false);
  });
  it("normalizes UUID casing before rejecting duplicate records and checking history cursors", () => {
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const first = { ...receipt, id };
    expect(() => parseEnrollmentHistory({ studentId: alice, items: [first, { ...first, id: id.toUpperCase() }], nextCursor: null }, alice)).toThrow(ApiClientError);
    expect(parseEnrollmentHistory({ studentId: alice, items: [{ ...first, id: id.toUpperCase() }], nextCursor: id }, alice)).toMatchObject({ items: [{ id }], nextCursor: id });
    const experienced = { ...terms, studentType: "experienced", id, version: 1, enabled: true };
    expect(() => parseEnrollmentCatalog({ ...catalog, offers: [
      { ...experienced, offerCode: "EXPERIENCED_GROUP_UNIFORM", includesUniform: true },
      { ...experienced, id: id.toUpperCase(), offerCode: "EXPERIENCED_GROUP_NO_UNIFORM", includesUniform: false },
    ] }, alice)).toThrow(ApiClientError);
  });
});

describe("Training current-account and mutation lifecycle", () => {
  it("loads once without renewal, coalesces duplicates, and explicitly refreshes", async () => {
    const api = gateway(); const state = createTrainingState(api, () => operation);
    state.setAccount(alice);
    await Promise.all([state.load(), state.load()]);
    expect(api.catalog).toHaveBeenCalledTimes(1);
    expect(api.catalog).toHaveBeenCalledWith(alice, false);
    await state.load(true);
    expect(api.history).toHaveBeenLastCalledWith(alice, null, true);
  });
  it("drops abandoned replies on account switch/sign-out and clears private memory", async () => {
    const api = gateway(); const waiting = deferred<typeof catalog>(); api.catalog.mockReturnValueOnce(waiting.promise);
    const state = createTrainingState(api, () => operation); state.setAccount(alice);
    const old = state.load(); await Promise.resolve(); state.setAccount(bob);
    waiting.resolve(catalog); await old;
    expect(state.getSnapshot().catalog).toBeNull(); expect(state.getSnapshot().history).toBeNull();
    state.setAccount(null); expect(state.getSnapshot().checkout).toBeNull();
  });
  it("keeps the same operation and payload for an ambiguous payment retry, even with changed inputs", async () => {
    const api = gateway(); api.submit.mockRejectedValueOnce(new ApiClientError("TIMEOUT"));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load(); await state.checkout(choices);
    await state.submit(claim);
    expect(state.getSnapshot().uncertain).toBe("payment");
    state.changeChoices(); expect(state.getSnapshot().checkout?.id).toBe(checkoutId);
    await state.submit({ ...claim, reference: "CHANGED", amountSentCentavos: 1 });
    expect(api.submit.mock.calls[0]).toEqual(api.submit.mock.calls[1]);
    expect(state.getSnapshot().receipt).toEqual(receipt); expect(state.getSnapshot().uncertain).toBeNull();
  });
  it("preserves an uncertain checkout operation on explicit retry and coalesces double submission", async () => {
    const api = gateway(); api.checkout.mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load();
    await state.checkout(choices); state.changeChoices();
    await state.checkout({...choices,offerId:bob,offerVersion:9});
    expect(api.checkout.mock.calls[0]).toEqual(api.checkout.mock.calls[1]);
    await Promise.all([state.submit(claim), state.submit(claim)]);
    expect(api.submit).toHaveBeenCalledTimes(1);
  });
  it("recovers the original uncertain summary without needing a still-visible catalog choice",async()=>{
    const api=gateway();api.checkout.mockRejectedValueOnce(new ApiClientError("TIMEOUT"));
    const state=createTrainingState(api,()=>operation);state.setAccount(alice);await state.load();await state.checkout(choices);
    await state.retryCheckout();expect(api.checkout.mock.calls[1]).toEqual(api.checkout.mock.calls[0]);
    expect(state.getSnapshot()).toMatchObject({checkout,uncertain:null});
  });
  it("recovers an unknown submission from authoritative own history", async () => {
    const api = gateway(); api.submit.mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load(); await state.checkout(choices); await state.submit(claim);
    api.history.mockResolvedValueOnce({ studentId: alice, items: [receipt], nextCursor: null });
    await state.load(true);
    expect(state.getSnapshot().receipt).toEqual(receipt); expect(state.getSnapshot().uncertain).toBeNull();
    expect(api.submit).toHaveBeenCalledTimes(1);
  });
  it("retains history on eligibility failure, preserves safe input on errors and clears on 403", async () => {
    const api = gateway(); api.catalog.mockRejectedValueOnce(new ApiClientError("ENROLLMENT_CONFLICT", 409));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load();
    expect(state.getSnapshot().history?.items).toEqual([]); expect(state.getSnapshot().catalogError).toContain("First enrollment");
    await state.checkout(choices);
    api.submit.mockRejectedValueOnce(new ApiClientError("PAYMENT_REFERENCE_UNAVAILABLE", 409)); await state.submit(claim);
    expect(state.getSnapshot().checkout?.id).toBe(checkoutId); expect(state.getSnapshot().error).toContain("reference");
    api.history.mockRejectedValueOnce(new ApiClientError("FORBIDDEN", 403)); await state.load(true);
    expect(state.getSnapshot().checkout).toBeNull(); expect(state.getSnapshot().history).toBeNull();
  });
  it("treats a closed first-enrollment catalog as normal after fresh own confirmed payment", async () => {
    const api = gateway();
    const confirmed = { ...receipt, status: "Confirmed" as const, version: 2, decidedAt: "2026-11-09T04:01:00.000Z" };
    api.history.mockResolvedValueOnce({ studentId: alice, items: [confirmed], nextCursor: null });
    api.catalog.mockRejectedValueOnce(new ApiClientError("ENROLLMENT_CONFLICT", 409));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load();
    expect(state.getSnapshot()).toMatchObject({ loaded: true, historyFresh: true, catalog: null, catalogError: null, error: null });
    expect(state.getSnapshot().history?.items).toEqual([confirmed]);
    expect(api.checkout).not.toHaveBeenCalled(); expect(api.submit).not.toHaveBeenCalled();
  });
  it("keeps real catalog failures visible and still clears paid history on permission denial", async () => {
    const api = gateway(); const confirmed = { ...receipt, status: "Confirmed" as const, version: 2, decidedAt: "2026-11-09T04:01:00.000Z" };
    api.history.mockResolvedValue({ studentId: alice, items: [confirmed], nextCursor: null });
    api.catalog.mockRejectedValueOnce(new ApiClientError("INTERNAL_ERROR", 500));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load();
    expect(state.getSnapshot().catalogError).not.toBeNull();
    api.catalog.mockRejectedValueOnce(new ApiClientError("FORBIDDEN", 403)); await state.load(true);
    expect(state.getSnapshot().history).toBeNull(); expect(state.getSnapshot().error).toContain("Profile");
  });
  it("respects safe Retry-After feedback and never retries automatically", async () => {
    const api = gateway(); api.history.mockRejectedValueOnce(new ApiClientError("RATE_LIMITED", 429, "12"));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load();
    expect(state.getSnapshot().error).toContain("12 seconds"); expect(api.history).toHaveBeenCalledTimes(1);
  });
  it("permits changing choices after a definitive missing-destination rejection", async () => {
    const api = gateway(); api.submit.mockRejectedValueOnce(new ApiClientError("PAYMENT_DESTINATION_UNAVAILABLE", 503));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load(); await state.checkout(choices);
    await state.submit(claim);
    expect(state.getSnapshot().uncertain).toBeNull();
    state.changeChoices(); expect(state.getSnapshot().checkout).toBeNull();
  });
  it("ignores a completed mutation after unmount and starts the next account empty", async () => {
    const api = gateway(); const waiting = deferred<typeof receipt>(); api.submit.mockReturnValueOnce(waiting.promise);
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load(); await state.checkout(choices);
    const action = state.submit(claim); await Promise.resolve(); state.setAccount(null); state.setAccount(bob);
    waiting.resolve(receipt); await action;
    expect(state.getSnapshot().receipt).toBeNull(); expect(state.getSnapshot().checkout).toBeNull();
  });
});

describe("bounded enrollment transport", () => {
  it("recovers a committed-but-lost payment through the real adapter/client without replaying POST", async () => {
    let recorded = false;
    const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
    const transport = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/student/training/offers")) return response(catalog);
      if (path.endsWith("/student/enrollment/checkouts")) return response({ studentId: alice, checkout });
      if (path.endsWith("/student/payments") && init?.method === "POST") {
        recorded = true; throw new Error("Synthetic response lost after server commit");
      }
      return response({ studentId: alice, items: recorded ? [receipt] : [], nextCursor: null });
    });
    const client = createApiClient({ baseUrl: () => "https://synthetic.example.test/api/v1", fetch: transport, readToken: async () => "synthetic" });
    const state = createTrainingState(createEnrollmentApi(client.request), () => operation);
    state.setAccount(alice); await state.load(); await state.checkout(choices); await state.submit(claim);
    expect(state.getSnapshot().uncertain).toBe("payment");
    await state.load(true);
    expect(state.getSnapshot().receipt).toEqual(receipt); expect(state.getSnapshot().uncertain).toBeNull();
    expect(transport.mock.calls.filter(call => String(call[0]).endsWith("/student/payments") && call[1]?.method === "POST")).toHaveLength(1);
  });
  it("accepts fixed history queries while rejecting identity/query injection", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"));
    const client = createApiClient({ baseUrl: () => "https://synthetic.example.test/api/v1", fetch: transport, readToken: async () => "synthetic" });
    await client.request(`/student/payments?limit=20&cursor=${paymentId}&activity=interactive`, "GET");
    for (const path of ["/student/payments?limit=51", `/student/payments?limit=20&userId=${bob}`, "/student/training/offers?activity=invalid"]) {
      await expect(client.request(path, "GET")).rejects.toMatchObject({ code: "API_CONFIGURATION" });
    }
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("uses account-bound parsers on actual adapter responses and never replays POST", async () => {
    const request = vi.fn().mockResolvedValueOnce({ studentId: bob, checkout });
    const adapter = createEnrollmentApi(request);
    await expect(adapter.checkout(alice, { ...choices, operationId: operation })).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("T018 navigation and progress recovery boundaries", () => {
  it("retains safe same-account state on offline refresh and restores fresh history explicitly", async () => {
    const api = gateway(); const state = createTrainingState(api, () => operation);
    state.setAccount(alice); await state.load(); await state.checkout(choices);
    api.history.mockRejectedValueOnce(new ApiClientError("NETWORK_ERROR"));
    await state.load(true);
    expect(state.getSnapshot()).toMatchObject({ historyFresh: false, checkout, history: { items: [] } });
    expect(state.getSnapshot().error).toContain("connection");
    await state.load(true);
    expect(state.getSnapshot().historyFresh).toBe(true); expect(state.getSnapshot().error).toBeNull();
    expect(api.submit).not.toHaveBeenCalled();
  });
  it("recovers a lost receipt on an older own history page without changing history order", async () => {
    const api = gateway(); api.submit.mockRejectedValueOnce(new ApiClientError("TIMEOUT"));
    const state = createTrainingState(api, () => operation);
    state.setAccount(alice); await state.load(); await state.checkout(choices); await state.submit(claim);
    const newer = { ...receipt, id: "00000000-0000-4000-8000-000000000008", checkoutId: "00000000-0000-4000-8000-000000000009", reference: "DIFFERENT-CLAIM" };
    api.history.mockResolvedValueOnce({ studentId: alice, items: [newer], nextCursor: newer.id });
    await state.load(true); expect(state.getSnapshot().uncertain).toBe("payment");
    api.history.mockResolvedValueOnce({ studentId: alice, items: [receipt], nextCursor: null });
    await state.moreHistory();
    expect(state.getSnapshot().receipt).toEqual(receipt); expect(state.getSnapshot().uncertain).toBeNull();
    expect(state.getSnapshot().history?.items.map(row => row.id)).toEqual([newer.id, receipt.id]);
    expect(api.submit).toHaveBeenCalledTimes(1);
  });
  it("ignores a late checkout after leaving the account and loads the next account separately", async () => {
    const api = gateway(); const waiting = deferred<typeof checkout>(); api.checkout.mockReturnValueOnce(waiting.promise);
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load();
    const creating = state.checkout(choices); await Promise.resolve();
    state.setAccount(null); state.setAccount(bob);
    api.history.mockResolvedValueOnce({ studentId: bob, items: [], nextCursor: null });
    api.catalog.mockResolvedValueOnce({ ...catalog, studentId: bob });
    await state.load(); waiting.resolve(checkout); await creating;
    expect(state.getSnapshot().catalog?.studentId).toBe(bob);
    expect(state.getSnapshot().checkout).toBeNull(); expect(state.getSnapshot().receipt).toBeNull();
    expect(state.getSnapshot().busy).toBeNull(); expect(state.getSnapshot().error).toBeNull();
  });
  it("does not recover an uncertain payment from another checkout/reference and preserves the original retry", async () => {
    const api = gateway(); api.submit.mockRejectedValueOnce(new ApiClientError("TIMEOUT"));
    const state = createTrainingState(api, () => operation); state.setAccount(alice); await state.load(); await state.checkout(choices); await state.submit(claim);
    api.history.mockResolvedValueOnce({ studentId: alice, items: [{ ...receipt, reference: "OTHER-REFERENCE" }], nextCursor: null });
    await state.load(true); expect(state.getSnapshot().receipt).toBeNull(); expect(state.getSnapshot().uncertain).toBe("payment");
    await state.submit({ ...claim, reference: "CHANGED" });
    expect(api.submit.mock.calls[0]).toEqual(api.submit.mock.calls[1]);
  });
});
