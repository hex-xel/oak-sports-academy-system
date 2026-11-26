import { parseRegistrationStorageEnv } from "../../config/registration-storage-env.js";
import { createPrivateRegistrationStorage } from "./storage.js";
import { createRegistrationDocumentService } from "./registration-documents.service.js";

/**
 * Compose backend-only document dependencies without doing network I/O or mounting routes.
 * @param source Already loaded private environment; no dotenv read or client request data.
 * @returns Restricted-database document service with the configured private Storage adapter.
 * @throws Static configuration error when required Storage settings are unavailable.
 * @remarks T016 calls this lazily; unrelated login/OTP construction remains unchanged.
 */
export function createConfiguredRegistrationDocumentService(source: NodeJS.ProcessEnv = process.env) {
  return createRegistrationDocumentService({ storage: createPrivateRegistrationStorage(parseRegistrationStorageEnv(source)) });
}
