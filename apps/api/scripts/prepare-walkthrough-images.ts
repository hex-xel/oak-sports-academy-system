import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { validateRegistrationImage } from "../src/modules/documents/image-validation.js";

// Offline synthetic test files only. No real identities, account access, Storage or provider calls.
try {
  if (process.argv.length > 2) throw new Error();
  const directory = new URL("../../../output/private-walkthrough-fixtures/images/", import.meta.url);
  mkdirSync(directory, { recursive: true });
  for (const [name, label] of [["photo.png", "SYNTHETIC PHOTO"], ["id-front.png", "DEMO ID FRONT"], ["id-back.png", "DEMO ID BACK"], ["receipt.png", "SYNTHETIC RECEIPT"]] as const) {
    const overlay = Buffer.from(`<svg width="400" height="400"><rect x="15" y="120" width="370" height="160" fill="white"/><text x="200" y="182" text-anchor="middle" font-size="22" fill="black">${label}</text><text x="200" y="224" text-anchor="middle" font-size="16" fill="black">TEST ONLY - NOT A REAL DOCUMENT</text></svg>`);
    const bytes = await sharp(randomBytes(400 * 400 * 3), { raw: { width: 400, height: 400, channels: 3 } }).composite([{ input: overlay }]).png().toBuffer();
    await validateRegistrationImage({ bytes, fileName: name, mimeType: "image/png" });
    writeFileSync(new URL(name, directory), bytes);
  }
  console.log("Four validated synthetic PNG files prepared in output/private-walkthrough-fixtures/images. Database and Storage unchanged.");
} catch {
  console.error("Could not prepare synthetic walkthrough images. No database or provider operation was attempted.");
  process.exitCode = 1;
}
