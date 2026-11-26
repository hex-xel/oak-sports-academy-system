import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ verify: vi.fn(), query: vi.fn(), execute: vi.fn(), transaction: vi.fn() }));
vi.mock("../../src/lib/prisma.js", () => ({ prisma: { $queryRaw: mocks.query, $executeRaw: mocks.execute, $transaction: mocks.transaction } }));
vi.mock("../../src/modules/auth/password.service.js", () => ({ verifyPassword: mocks.verify }));
import { adminLogin } from "../../src/modules/auth/admin-auth.service.js";

const adminAccount = {
  id: "00000000-0000-4000-8000-000000000010",
  email: "admin@example.test",
  passwordHash: "private-admin-digest",
  role: "ADMIN",
  status: "ACTIVE",
  emailVerifiedAt: new Date(),
};
let found: Record<string, unknown> | null;
const expiry = new Date("2026-11-08T23:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
  found = { ...adminAccount };
  mocks.verify.mockImplementation(async (_password, digest) => digest !== null);
  mocks.execute.mockResolvedValue(1);
  mocks.query.mockImplementation(async (sql: TemplateStringsArray) =>
    sql.join("").includes("oak_auth_lookup") ? (found ? [found] : []) : [{ expiresAt: expiry }],
  );
  mocks.transaction.mockImplementation(async (work) => work({ $queryRaw: mocks.query, $executeRaw: mocks.execute }));
});

const attemptValues = () => mocks.execute.mock.calls.map((args) => args.slice(1));

describe("Administrator login service orchestration", () => {
  it("authenticates an active Admin, stores session hash, and records successful attempt", async () => {
    const result = await adminLogin({ email: " Admin@Example.Test ", password: " AdminSecret123! " }, { ipAddress: "127.0.0.1" });
    expect(mocks.verify).toHaveBeenCalledTimes(1);
    expect(mocks.verify).toHaveBeenCalledWith(" AdminSecret123! ", "private-admin-digest");
    expect(mocks.query.mock.calls[0]?.slice(1)).toEqual(["admin@example.test"]);
    expect(result).toEqual({
      user: { id: adminAccount.id, email: adminAccount.email, role: "ADMIN", status: "ACTIVE" },
      expiresAt: expiry,
      sessionToken: expect.stringMatching(/^[0-9a-f]{64}$/),
    });

    const insertion = mocks.query.mock.calls.find((args) => args[0].join("").includes("oak_create_session"));
    expect(insertion?.[2]).toBe(createHash("sha256").update(result.sessionToken).digest("hex"));
    expect(attemptValues()).toEqual([["admin@example.test", "127.0.0.1", true]]);
  });

  it("rejects STUDENT role with FORBIDDEN (403)", async () => {
    found = { ...adminAccount, role: "STUDENT" };
    await expect(adminLogin({ email: adminAccount.email, password: "valid" }))
      .rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    expect(attemptValues()).toEqual([[adminAccount.email, "unknown", false]]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    [{ emailVerifiedAt: null }, "EMAIL_NOT_VERIFIED", 403],
    [{ status: "SUSPENDED" }, "ACCOUNT_SUSPENDED", 403],
    [{ status: "PENDING_APPROVAL" }, "ACCOUNT_PENDING_APPROVAL", 403],
    [{ status: "unknown" }, "FORBIDDEN", 403],
  ])("enforces account eligibility checks %j after password match", async (patch, code, status) => {
    found = { ...adminAccount, ...patch };
    await expect(adminLogin({ email: adminAccount.email, password: "valid" }))
      .rejects.toMatchObject({ code, status });
    expect(attemptValues()).toEqual([[adminAccount.email, "unknown", false]]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(["unknown", "wrong"])("returns identical 401 INVALID_CREDENTIALS for %s account with dummy verification", async (kind) => {
    if (kind === "unknown") found = null;
    mocks.verify.mockResolvedValue(false);
    await expect(adminLogin({ email: adminAccount.email, password: "wrong" }))
      .rejects.toMatchObject({ code: "INVALID_CREDENTIALS", status: 401 });
    expect(mocks.verify).toHaveBeenCalledTimes(1);
    expect(mocks.verify).toHaveBeenCalledWith("wrong", kind === "unknown" ? null : "private-admin-digest");
    expect(attemptValues()).toEqual([[adminAccount.email, "unknown", false]]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
