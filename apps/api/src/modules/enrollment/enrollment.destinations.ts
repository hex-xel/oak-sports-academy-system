import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { PaymentDestinationSnapshot } from "@oak/shared";
import { ApiError } from "../../middleware/error-handler.js";

const entry = (file: string) => z.object({
  payeeName: z.string().trim().min(1).max(200), qrAssetFile: z.literal(file),
}).strict();
const schema = z.object({ mode: z.enum(["synthetic", "live"]),
  gcash: entry("gcash-qr.png"), qrPh: entry("qr-ph-qr.png"),
}).strict();

/**
 * Read server-owned destination metadata and fingerprint the exact bundled QR assets.
 * @returns Public immutable metadata; no credentials, participant data or file paths.
 * @throws Safe PAYMENT_DESTINATION_UNAVAILABLE when missing/malformed or synthetic in production.
 * @remarks No network/setup work. Fixed paths cannot be supplied by a request. Real
 * recipient/QR approval remains the owner's deployment checkpoint, not QR settlement.
 */
export function readPaymentDestination(): PaymentDestinationSnapshot {
  try {
    const config = schema.parse(JSON.parse(readFileSync(new URL("../../../../../config/payment-destinations.json", import.meta.url), "utf8")));
    const versions = z.object({ gcash: z.string().regex(/^[0-9a-f]{64}$/), qrPh: z.string().regex(/^[0-9a-f]{64}$/) }).strict()
      .parse(JSON.parse(readFileSync(new URL("../../../../../config/payment-asset-versions.json", import.meta.url), "utf8")));
    if (config.mode === "synthetic" && process.env.NODE_ENV === "production") throw 0;
    if (config.mode === "live" && /demo|synthetic|fixture/i.test(config.gcash.payeeName + config.qrPh.payeeName)) throw 0;
    const asset = (file: "gcash-qr.png" | "qr-ph-qr.png") => {
      const bytes = readFileSync(new URL(`../../../../mobile/assets/payments/${file}`, import.meta.url));
      if (bytes.length < 8 || bytes.length > 2 * 1024 * 1024 || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw 0;
      return createHash("sha256").update(bytes).digest("hex");
    };
    if (asset("gcash-qr.png") !== versions.gcash || asset("qr-ph-qr.png") !== versions.qrPh) throw 0;
    return { mode: config.mode,
      gcash: { payeeName: config.gcash.payeeName, assetVersion: versions.gcash },
      qrPh: { payeeName: config.qrPh.payeeName, assetVersion: versions.qrPh } };
  } catch { throw new ApiError("PAYMENT_DESTINATION_UNAVAILABLE"); }
}
