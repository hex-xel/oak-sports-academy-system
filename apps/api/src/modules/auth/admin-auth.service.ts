import type { Prisma, PrismaClient, User } from "@prisma/client";
import type { UserSummary } from "@oak/shared";
import { prisma } from "../../lib/prisma.js";
import { ApiError } from "../../middleware/error-handler.js";
import { loginSchema } from "./auth.schemas.js";
import { verifyPassword } from "./password.service.js";
import { createSession, type SessionMetadata } from "./session.service.js";

type CredentialRow = Pick<User, "id" | "email" | "passwordHash" | "role" | "status" | "emailVerifiedAt">;
type QueryClient = Pick<PrismaClient, "$queryRaw" | "$executeRaw">;

/** Internal service login output; session token is returned strictly for HttpOnly cookie issuance. */
export type AdminLoginResult = Readonly<{
  user: UserSummary;
  sessionToken: string;
  expiresAt: Date;
}>;

async function lookup(email: string, client: QueryClient): Promise<CredentialRow | null> {
  const rows = await client.$queryRaw<CredentialRow[]>`SELECT * FROM public.oak_auth_lookup(${email})`;
  if (rows.length > 1) throw new ApiError("INTERNAL_ERROR");
  return rows[0] ?? null;
}

/**
 * Enforce strict Administrator-only eligibility before session creation.
 * Rejects Student accounts with FORBIDDEN to ensure the browser Admin endpoint
 * cannot be accessed by non-administrative users.
 */
function checkAdminEligibility(account: CredentialRow): void {
  if (account.role !== "ADMIN") throw new ApiError("FORBIDDEN");
  if (account.status === "SUSPENDED") throw new ApiError("ACCOUNT_SUSPENDED");
  if (account.status === "PENDING_APPROVAL") throw new ApiError("ACCOUNT_PENDING_APPROVAL");
  if (account.status !== "ACTIVE") throw new ApiError("FORBIDDEN");
  if (account.emailVerifiedAt === null) throw new ApiError("EMAIL_NOT_VERIFIED");
}

async function recordAttempt(email: string, ip: string | null, succeeded: boolean, client: QueryClient): Promise<void> {
  await client.$executeRaw`SELECT public.oak_record_sign_in_attempt(${email}, ${ip}, ${succeeded})`;
}

/**
 * Authenticates an Administrator through the restricted pre-auth SQL path.
 * Reuses the Argon2id verification and session primitives from the authentication foundation.
 * 
 * Security and Boundary Guarantees:
 * - Constant-time dummy verification protects against account enumeration for unknown emails.
 * - Only verified ACTIVE accounts with role ADMIN are permitted; Students receive FORBIDDEN (403).
 * - Session creation holds an account row lock in PostgreSQL to prevent race conditions.
 * - Successful and failed sign-in attempts are recorded with client IP (never passwords or tokens).
 * - Returns the raw sessionToken strictly to the controller for HttpOnly cookie setting.
 * 
 * @param input Untrusted JSON credentials containing email and password.
 * @param metadata Server-observed IP and user-agent metadata for session tracking.
 * @param client Restricted runtime Prisma client dependency.
 * @returns Safe Admin identity, raw session token, and absolute expiration date.
 * @throws Safe ApiError (INVALID_CREDENTIALS, FORBIDDEN, ACCOUNT_SUSPENDED, etc.).
 */
export async function adminLogin(
  input: unknown,
  metadata: SessionMetadata = {},
  client: PrismaClient = prisma,
): Promise<AdminLoginResult> {
  const credentials = loginSchema.parse(input);
  const ip = metadata.ipAddress?.slice(0, 45) ?? "unknown";

  try {
    const account = await lookup(credentials.email, client);
    const matches = await verifyPassword(credentials.password, account?.passwordHash ?? null);
    if (!account || !matches) {
      throw new ApiError("INVALID_CREDENTIALS");
    }

    checkAdminEligibility(account);

    return await client.$transaction(async (tx: Prisma.TransactionClient): Promise<AdminLoginResult> => {
      const session = await createSession(account.id, metadata, tx);

      // Re-read account under the row lock held by oak_create_session to prevent
      // a concurrent role downgrade or password change from completing login.
      const current = await lookup(credentials.email, tx);
      if (!current || current.id !== account.id || current.passwordHash !== account.passwordHash) {
        throw new ApiError("FORBIDDEN");
      }
      checkAdminEligibility(current);

      await recordAttempt(credentials.email, ip, true, tx);

      return {
        user: { id: current.id, email: current.email, role: "ADMIN", status: "ACTIVE" },
        sessionToken: session.sessionToken,
        expiresAt: session.expiresAt,
      };
    }, { isolationLevel: "ReadCommitted", maxWait: 5_000, timeout: 10_000 });
  } catch (error) {
    await recordAttempt(credentials.email, ip, false, client);
    throw error;
  }
}
