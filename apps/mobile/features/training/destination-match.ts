import type { PaymentDestinationSnapshot } from "@oak/shared";

/**
 * Require the displayed bundle's QR/payee/version to match the server's immutable metadata.
 * @param server Current catalog or frozen checkout destination; absent metadata disables payment.
 * @param bundled Public metadata fingerprinted alongside the static mobile QR assets.
 * @param development Explicit bundle mode; synthetic destinations are development-only.
 * @returns Whether both payment methods can safely display their matching QR; pure, no I/O.
 */
export function matchesPaymentDestination(server: PaymentDestinationSnapshot | null,
  bundled: PaymentDestinationSnapshot, development: boolean): boolean {
  return Boolean(server && (server.mode === "live" || development) && server.mode === bundled.mode &&
    server.gcash.assetVersion === bundled.gcash.assetVersion && server.qrPh.assetVersion === bundled.qrPh.assetVersion &&
    server.gcash.payeeName === bundled.gcash.payeeName && server.qrPh.payeeName === bundled.qrPh.payeeName);
}
