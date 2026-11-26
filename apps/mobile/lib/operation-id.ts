/**
 * Generate a non-secret UUID for a single account-scoped retry operation.
 * @returns RFC4122-v4-shaped identifier; the server still checks session, owner and payload.
 * @remarks Source: RegistrationWizard.tsx generateUUID's Expo Go compatibility
 * workaround: ExpoCrypto may be unavailable. Prefer Web Crypto when present; the
 * existing JS fallback is suitable only for non-authorizing operation identifiers.
 * Never use this helper for credentials, bearer tokens, OTPs or cryptographic keys.
 */
export function createOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    try { return globalThis.crypto.randomUUID(); } catch { /* Use the existing operation-only fallback. */ }
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, character => {
    const random = Math.floor(Math.random() * 16);
    return (character === "x" ? random : (random & 3) | 8).toString(16);
  });
}
