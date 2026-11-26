import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { parseRegistrationStorageEnv } from "../../config/registration-storage-env.js";
import { createPrivateRegistrationStorage } from "../documents/storage.js";
import { hashPassword } from "../auth/password.service.js";

let replacementHash: Promise<string> | undefined;

function retiredCredential(): Promise<string> {
  replacementHash ??= hashPassword(randomUUID()).catch((error: unknown) => {
    replacementHash = undefined;
    throw error;
  });
  return replacementHash;
}

/** Releases the address of an expired draft while retaining its audit-linked record. */
export async function retireExpiredRegistrationDraft(email: string, client: PrismaClient): Promise<void> {
  if (process.env.REGISTRATION_DRAFT_EXPIRY_ENABLED !== "true") return;
  await client.$queryRaw`SELECT public.oak_retire_registration_draft(
    ${email}, ${await retiredCredential()}
  )`;
}

/** Schedules bounded draft retirement and returns a shutdown callback. */
export function startRegistrationDraftSweep(client: PrismaClient): () => void {
  if (process.env.REGISTRATION_DRAFT_EXPIRY_ENABLED !== "true") return () => {};
  let inFlight = false;

  async function sweep(): Promise<void> {
    await client.$queryRaw`SELECT public.oak_sweep_registration_drafts(${await retiredCredential()})`;
    const documents = await client.$queryRaw<{ id: string; objectKey: string }[]>`
      SELECT id, "objectKey" FROM public.oak_retired_registration_documents()
    `;
    if (!documents.length) return;
    const storage = createPrivateRegistrationStorage(parseRegistrationStorageEnv());
    const results = await Promise.allSettled(documents.map(async document => {
      await storage.remove(document.objectKey);
      await client.$executeRaw`SELECT public.oak_finish_retired_registration_document(${document.id}::uuid)`;
    }));
    if (results.some(result => result.status === "rejected")) {
      console.error("Some retired registration files still need cleanup.");
    }
  }
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void sweep().catch(() => {
      console.error("Registration draft retirement sweep failed.");
    }).finally(() => { inFlight = false; });
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}