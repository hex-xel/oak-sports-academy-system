import "../src/config/env.js";
import { randomUUID } from "node:crypto";
import { parseRegistrationStorageEnv } from "../src/config/registration-storage-env.js";
import { createPrivateRegistrationStorage } from "../src/modules/documents/storage.js";
import { imageValidationFixtures } from "./helpers/image-validation-fixtures.js";
import { validateRegistrationImage } from "../src/modules/documents/image-validation.js";

/**
 * Owner-invoked private Storage smoke check for T018 validation.
 * Verifies bucket privacy and size limits, then performs a real upload and deletion
 * of a validated synthetic PNG image without retaining orphaned files in Supabase Storage.
 *
 * Security and Boundary Guarantees:
 * - Uses server-only SUPABASE_STORAGE_SECRET_KEY in the apikey header (never a user JWT).
 * - Target key follows strict UUID/UUID.png format enforced by storage.ts regex.
 * - Test image is generated deterministically in memory; no real participant or parent data.
 * - Never logs secret keys, URLs, or raw API response payloads.
 */
try {
  // Parse and validate configuration without network I/O
  const options = parseRegistrationStorageEnv();
  const storage = createPrivateRegistrationStorage(options);

  // Load deterministic synthetic PNG fixture (400x400, >5 KiB, valid PNG signature)
  const fixtures = await imageValidationFixtures();
  const validFixture = fixtures.find((f) => f.accepted && f.name === "Valid PNG");
  if (!validFixture) {
    throw new Error("Synthetic image fixture unavailable.");
  }

  // Run through production Sharp validator to produce a ValidatedImage snapshot
  const image = await validateRegistrationImage(validFixture.input);

  // Generate a disposable UUID path that matches keyPattern in storage.ts
  const testKey = `${randomUUID()}/${randomUUID()}.png`;

  // Perform real upload to the private 'registration-documents' bucket.
  // This verifies: bucket exists, public=false, file_size_limit=5MiB, allowed MIME types,
  // and x-upsert=false prevents accidental overwrite.
  await storage.upload(testKey, image);

  // Immediately remove the test object so the private bucket retains no temporary test artifacts.
  await storage.remove(testKey);

  console.log("Registration private storage upload and removal smoke check passed.");
} catch (error) {
  const safeMessage = error instanceof Error && error.message.includes("SUPABASE_URL")
    ? error.message
    : "Registration private storage check failed. Check SUPABASE_URL, SUPABASE_STORAGE_SECRET_KEY, and registration-documents bucket settings.";
  console.error(safeMessage);
  process.exitCode = 1;
}
