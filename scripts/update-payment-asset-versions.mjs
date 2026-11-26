import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

// Owner-run after replacing approved QR assets, before rebuilding the mobile bundle.
const digest = file => createHash("sha256").update(readFileSync(
  new URL(`../apps/mobile/assets/payments/${file}`, import.meta.url))).digest("hex");
const versions = { gcash: digest("gcash-qr.png"), qrPh: digest("qr-ph-qr.png") };
writeFileSync(new URL("../config/payment-asset-versions.json", import.meta.url), JSON.stringify(versions, null, 2) + "\n");
console.log("Updated bundled payment asset fingerprints. Rebuild/reload the app and API before review.");
