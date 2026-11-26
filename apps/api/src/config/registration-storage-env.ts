import type { RegistrationStorageOptions } from "../modules/documents/storage.js";
import { createPrivateRegistrationStorage } from "../modules/documents/storage.js";

/**
 * Parse independent server-only Storage settings without loading files or contacting Supabase.
 * @param source Already loaded private environment; defaults to process variables.
 * @returns Validated project origin and server-only secret, never credentials for Prisma.
 * @throws Static error naming configuration variables only; no values or nested causes.
 * @remarks No logging or network I/O; does not install a fallback or public client.
 */
export function parseRegistrationStorageEnv(source: NodeJS.ProcessEnv = process.env): RegistrationStorageOptions {
  if(source.OAK_OFFLINE === "1") {
    const options={url:"offline://defense",secretKey:""};
    createPrivateRegistrationStorage(options);
    return Object.freeze(options);
  }
  const options = { url: source.SUPABASE_URL ?? "", secretKey: source.SUPABASE_STORAGE_SECRET_KEY ?? "" };
  try { createPrivateRegistrationStorage(options); }
  catch { throw new Error("Invalid registration Storage environment: SUPABASE_URL or SUPABASE_STORAGE_SECRET_KEY."); }
  return Object.freeze(options);
}
