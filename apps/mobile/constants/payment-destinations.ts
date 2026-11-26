// Public academy display configuration only. Credentials never belong in this file.
const config = require("../../../config/payment-destinations.json") as {
  mode: "synthetic" | "live";
  gcash: { payeeName: string };
  qrPh: { payeeName: string };
};
const versions = require("../../../config/payment-asset-versions.json") as { gcash: string; qrPh: string };

/** Public payment-display fixtures; the backend must separately enforce live-payment readiness. */
export const PAYMENT_DESTINATIONS = {
  mode: config.mode,
  gcash: { payeeName: config.gcash.payeeName, assetVersion: versions.gcash, image: require("../assets/payments/gcash-qr.png") },
  qr_ph: { payeeName: config.qrPh.payeeName, assetVersion: versions.qrPh, image: require("../assets/payments/qr-ph-qr.png") },
} as const;
