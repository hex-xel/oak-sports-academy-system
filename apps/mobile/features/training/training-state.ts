import type { CreateEnrollmentCheckoutRequest, EnrollmentCatalog, EnrollmentCheckout, EnrollmentPaymentHistory,
  EnrollmentPaymentReceipt, SubmitEnrollmentPaymentRequest } from "@oak/shared";
import { ApiClientError } from "../../lib/api";
import { enrollmentApi } from "../../lib/enrollment-api";

/** Private current-account UI memory; an uncertain claim keeps its original retry operation. */
export type TrainingViewState = Readonly<{
  busy: "loading" | "checkout" | "payment" | "history" | null;
  loaded: boolean; historyFresh: boolean; catalog: EnrollmentCatalog | null; history: EnrollmentPaymentHistory | null;
  checkout: EnrollmentCheckout | null; receipt: EnrollmentPaymentReceipt | null;
  error: string | null; catalogError: string | null; uncertain: "checkout" | "payment" | null;
}>;
/** Existing validated adapter seam; no native modules are required by this lifecycle. */
export type TrainingGateway = typeof enrollmentApi;

function feedback(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.status === 401) return "Your session has ended. Please sign in again.";
    if (error.status === 403) return "Training is not available for this account. Contact the academy, or log out from Profile.";
    if (error.code === "PAYMENT_REFERENCE_UNAVAILABLE") return "This reference is unavailable. Check your payment history or contact the academy before using another reference.";
    if (error.code === "PAYMENT_AMOUNT_MISMATCH") return "Enter the exact full amount shown in your enrollment summary.";
    if (error.code === "PAYMENT_DESTINATION_UNAVAILABLE") return "Payment QR is unavailable. Refresh or contact the academy.";
    if (error.code === "ENROLLMENT_DEADLINE_PASSED") return "The enrollment payment deadline has passed. Contact the academy for help.";
    if (error.code === "ENROLLMENT_CONFLICT") return "Enrollment or payment has changed. Refresh your history before continuing.";
    if (error.status === 429) {
      const seconds = error.retryAfter && /^\d{1,6}$/.test(error.retryAfter) ? Number(error.retryAfter) : null;
      return seconds ? `Too many requests. Try again after ${seconds} seconds.` : "Too many requests. Wait before trying again.";
    }
    if (error.code === "TIMEOUT") return "The request timed out. Its result may still be recorded. Retry the same request or refresh your history.";
    if (error.code === "NETWORK_ERROR") return "Could not connect. Check your connection, then retry the same request.";
  }
  return "Could not confirm the result. Retry the same request or refresh your history.";
}
function ambiguous(error: unknown): boolean {
  if (error instanceof ApiClientError && error.code === "PAYMENT_DESTINATION_UNAVAILABLE") return false;
  return !(error instanceof ApiClientError) || error.status === 0 || error.status >= 500;
}
const initial = (): TrainingViewState => ({ busy: null, loaded: false, historyFresh: false, catalog: null, history: null,
  checkout: null, receipt: null, error: null, catalogError: null, uncertain: null });

/**
 * Create account-isolated enrollment UI memory with explicit single-attempt mutations.
 * @param gateway Validated API adapter; injection permits native-free lifecycle testing.
 * @param operationId UUID source supplied by the screen; identifiers never authorize access.
 * @returns Subscription, account lifecycle, refresh/history, checkout and stable payment retries.
 * @throws No request error escapes actions; safe feedback is published. Configuration UUID errors surface.
 * @remarks Sign-out/unmount invalidates replies and clears private memory. No polling,
 * automatic retries or payment persistence. A returning screen reconciles server history.
 */
export function createTrainingState(gateway: TrainingGateway, operationId: () => string) {
  let account: string | null = null;
  let generation = 0;
  let state = initial();
  let pending: Promise<void> | undefined;
  let checkoutRequest: CreateEnrollmentCheckoutRequest | null = null;
  let paymentRequest: SubmitEnrollmentPaymentRequest | null = null;
  const listeners = new Set<() => void>();
  const publish = (patch: Partial<TrainingViewState>) => { state = { ...state, ...patch }; listeners.forEach(listener => listener()); };
  const current = (userId: string, stamp: number) => account === userId && generation === stamp;
  function run(busy: NonNullable<TrainingViewState["busy"]>, work: (userId: string, stamp: number) => Promise<void>): Promise<void> {
    if (!account) return Promise.resolve();
    if (pending) return pending;
    const userId = account; const stamp = generation;
    publish({ busy, error: null, ...(busy === "loading" ? { historyFresh: false } : {}) });
    pending = (async () => {
      await Promise.resolve();
      try { if (current(userId, stamp)) await work(userId, stamp); }
      catch (error) {
        if (!current(userId, stamp)) return;
        const denied = error instanceof ApiClientError && (error.status === 401 || error.status === 403);
        if (denied) { checkoutRequest = null; paymentRequest = null; publish({ ...initial(), loaded: true, error: feedback(error) }); }
        else publish({ error: feedback(error),
          ...(busy === "checkout" || busy === "payment" ? { uncertain: ambiguous(error) ? busy : null } : {}) });
      } finally { if (current(userId, stamp)) { pending = undefined; publish({ busy: null }); } }
    })();
    return pending;
  }
  function acceptReceipt(receipt: EnrollmentPaymentReceipt): void {
    paymentRequest = null;
    const history = state.history;
    publish({ receipt, uncertain: null, error: null,
          ...(history ? { history: { ...history, items: history.items.some(row => row.id === receipt.id)
            ? history.items.map(row => row.id === receipt.id ? receipt : row) : [receipt, ...history.items] } } : {}) });
  }
  function recoverFromHistory(items: readonly EnrollmentPaymentReceipt[]): void {
    const submitted = paymentRequest;
    if (!submitted) return;
      const saved = items.find(row => row.checkoutId === submitted.checkoutId && row.method === submitted.method && row.receiptId === submitted.receiptId &&
      row.amountSentCentavos === submitted.amountSentCentavos && row.reference.toUpperCase() === submitted.reference.trim().toUpperCase());
    if (saved) acceptReceipt(saved);
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setAccount: (userId: string | null) => {
      if (userId === account) return;
      account = userId; generation++; pending = undefined; checkoutRequest = null; paymentRequest = null;
      state = initial(); listeners.forEach(listener => listener());
    },
    load: (interactive = false) => run("loading", async (userId, stamp) => {
      // History is required before offering a new claim; catalog failure must not
      // hide a paid/ineligible Student's existing own receipts.
      const [history, catalog] = await Promise.allSettled([gateway.history(userId, null, interactive), gateway.catalog(userId, interactive)]);
      if (!current(userId, stamp)) return;
      if (history.status === "rejected") throw history.reason;
      if (catalog.status === "rejected" && catalog.reason instanceof ApiClientError && [401, 403].includes(catalog.reason.status)) throw catalog.reason;
      // First enrollment closes after confirmation. Fresh own payment proof makes
      // that expected conflict a success state; transport/permission failures stay visible.
      const alreadyEnrolled = history.value.items.some(row => row.status === "Confirmed");
      publish({ loaded: true, historyFresh: true, history: history.value,
        catalog: catalog.status === "fulfilled" ? catalog.value : null,
        catalogError: catalog.status === "rejected" ? (catalog.reason instanceof ApiClientError && catalog.reason.code === "ENROLLMENT_CONFLICT"
          ? alreadyEnrolled ? null : "First enrollment is unavailable for your current account records. Contact the academy if you need assistance." : feedback(catalog.reason)) : null });
      if (state.receipt) {
        const latest = history.value.items.find(row => row.id === state.receipt?.id);
        if (latest) publish({ receipt: latest });
      }
      recoverFromHistory(history.value.items);
    }),
    moreHistory: () => run("history", async (userId, stamp) => {
      const before = state.history;
      if (!before?.nextCursor) return;
      const page = await gateway.history(userId, before.nextCursor, true);
      if (!current(userId, stamp)) return;
      const seen = new Set(before.items.map(row => row.id));
      publish({ history: { ...page, items: [...before.items, ...page.items.filter(row => !seen.has(row.id))] } });
      recoverFromHistory(state.history?.items ?? []);
    }),
    checkout: (choices: Omit<CreateEnrollmentCheckoutRequest, "operationId">) => run("checkout", async (userId, stamp) => {
      if (state.uncertain === "payment") return;
      if (!checkoutRequest || (state.uncertain !== "checkout" && JSON.stringify({ ...checkoutRequest, operationId: null }) !== JSON.stringify({ ...choices, operationId: null }))) {
        checkoutRequest = { ...choices, operationId: operationId() };
      }
      const checkout = await gateway.checkout(userId, checkoutRequest);
      if (current(userId, stamp)) publish({ checkout, receipt: null, uncertain: null });
    }),
    retryCheckout: () => run("checkout", async (userId, stamp) => {
      if (state.uncertain !== "checkout" || !checkoutRequest) return;
      const checkout = await gateway.checkout(userId, checkoutRequest);
      if (current(userId, stamp)) publish({ checkout, receipt: null, uncertain: null });
    }),
    changeChoices: () => {
      if (pending || state.uncertain) return;
      checkoutRequest = null; paymentRequest = null;
      publish({ checkout: null, receipt: null, uncertain: null, error: null });
    },
    submit: (claim: Omit<SubmitEnrollmentPaymentRequest, "operationId" | "checkoutId">) => run("payment", async (userId, stamp) => {
      if (!state.checkout) return;
      // An unknown result locks the original payload/operation until receipt
      // recovery; changed form values can never silently become a second claim.
      if (!paymentRequest || state.uncertain !== "payment") paymentRequest = { ...claim, checkoutId: state.checkout.id, operationId: operationId() };
      const receipt = await gateway.submit(userId, paymentRequest);
      if (current(userId, stamp)) acceptReceipt(receipt);
    }),
  };
}
