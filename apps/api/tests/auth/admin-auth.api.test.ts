import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type AppRuntime } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { createSecurityDatabase } from "../helpers/db.js";
import { ADMIN_SESSION_COOKIE_NAME } from "../../src/modules/auth/admin-auth.controller.js";

const fixture = createSecurityDatabase();
let runtime: AppRuntime;
const adminPassword = "synthetic-fixture-password-only";

function extractCookie(res: request.Response, name: string): string | undefined {
  const cookies = res.headers["set-cookie"];
  if (!cookies) return undefined;
  const cookieList = Array.isArray(cookies) ? cookies : [cookies];
  for (const c of cookieList) {
    const match = new RegExp(`^${name}=([^;]+)`).exec(c);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

describe("Administrator browser authentication HTTP boundary", () => {
  beforeAll(() => fixture.connect());
  beforeEach(async () => {
    await fixture.reset();
    runtime = createApp();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    runtime?.close();
  });
  afterAll(async () => {
    await prisma.$disconnect();
    await fixture.close();
  });

  describe("POST /api/v1/auth/admin/login", () => {
    it("authenticates active Admin, sets HttpOnly cookie, and returns safe body without token JSON", async () => {
      const res = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: adminPassword });

      expect(res.status).toBe(200);

      // Verify response body has safe Admin projection and no sessionToken or password
      expect(res.body).toEqual({
        user: {
          id: fixture.actor.id,
          email: `${fixture.actor.id}@example.test`,
          role: "ADMIN",
          status: "ACTIVE",
        },
        landingPath: "/admin",
        expiresAt: expect.any(String),
      });
      expect(res.body).not.toHaveProperty("sessionToken");
      expect(res.body).not.toHaveProperty("passwordHash");
      expect(JSON.stringify(res.body)).not.toContain("password");

      // Verify Set-Cookie header contains HttpOnly session cookie
      const cookieHeader = res.headers["set-cookie"];
      expect(cookieHeader).toBeDefined();
      const rawCookie = Array.isArray(cookieHeader) ? cookieHeader[0]! : cookieHeader!;
      expect(rawCookie).toContain(`${ADMIN_SESSION_COOKIE_NAME}=`);
      expect(rawCookie.toLowerCase()).toContain("httponly");
      expect(rawCookie.toLowerCase()).toContain("samesite=lax");
      expect(rawCookie.toLowerCase()).toContain("path=/");
    });

    it("rejects native mobile client with 400 UNSUPPORTED_CLIENT", async () => {
      const res = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${fixture.actor.id}@example.test`, password: adminPassword });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("UNSUPPORTED_CLIENT");
      expect(res.headers["set-cookie"]).toBeUndefined();
    });

    it("rejects Student credentials with 403 FORBIDDEN", async () => {
      const res = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.alice.id}@example.test`, password: adminPassword });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN");
      expect(res.headers["set-cookie"]).toBeUndefined();
    });

    it("prevents Admin from authenticating via native Student login endpoint", async () => {
      const res = await request(runtime.app)
        .post("/api/v1/auth/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${fixture.actor.id}@example.test`, password: adminPassword });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe("FORBIDDEN");
      expect(res.headers["set-cookie"]).toBeUndefined();
    });

    it("rejects invalid credentials with 401 INVALID_CREDENTIALS", async () => {
      const res = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: "wrong-password" });

      expect(res.status).toBe(401);
      expect(res.body.code).toBe("INVALID_CREDENTIALS");
      expect(res.headers["set-cookie"]).toBeUndefined();
    });

    it("rejects malformed bodies with 400 VALIDATION_ERROR", async () => {
      for (const bad of [{}, { email: "notanemail" }, { email: "a@b.test" }]) {
        const res = await request(runtime.app)
          .post("/api/v1/auth/admin/login")
          .send(bad);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe("VALIDATION_ERROR");
      }
    });
  });

  describe("GET /api/v1/auth/admin/session", () => {
    it("restores Admin session via Cookie header", async () => {
      // First log in to obtain the cookie
      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: adminPassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME);
      expect(cookie).toBeDefined();

      // Restore session using the cookie
      const sessionRes = await request(runtime.app)
        .get("/api/v1/auth/admin/session")
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(sessionRes.status).toBe(200);
      expect(sessionRes.body).toEqual({
        user: {
          id: fixture.actor.id,
          email: `${fixture.actor.id}@example.test`,
          displayName: fixture.actor.displayName,
          role: "ADMIN",
          status: "ACTIVE",
        },
        landingPath: "/admin",
        expiresAt: expect.any(String),
      });
      expect(sessionRes.body).not.toHaveProperty("sessionToken");
    });

    it("restores Admin session via translated Bearer header (Next.js proxy support)", async () => {
      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: adminPassword });
      const token = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME);
      expect(token).toBeDefined();

      const sessionRes = await request(runtime.app)
        .get("/api/v1/auth/admin/session")
        .set("Authorization", `Bearer ${token}`);

      expect(sessionRes.status).toBe(200);
      expect(sessionRes.body.user.role).toBe("ADMIN");
      expect(sessionRes.body.user.id).toBe(fixture.actor.id);
    });

    it("rejects Student session on admin session endpoint with 403 FORBIDDEN", async () => {
      // Create student session via native login
      const studentRes = await request(runtime.app)
        .post("/api/v1/auth/login")
        .set("X-Client-Platform", "mobile")
        .send({ email: `${fixture.alice.id}@example.test`, password: adminPassword });
      const studentToken = studentRes.body.sessionToken;

      const adminSessionRes = await request(runtime.app)
        .get("/api/v1/auth/admin/session")
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${studentToken}`);

      expect(adminSessionRes.status).toBe(403);
      expect(adminSessionRes.body.code).toBe("FORBIDDEN");
    });

    it("returns 401 UNAUTHENTICATED when no cookie or bearer is provided", async () => {
      const res = await request(runtime.app).get("/api/v1/auth/admin/session");
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHENTICATED");
    });

    it("returns 401 UNAUTHENTICATED for malformed or expired token", async () => {
      const res = await request(runtime.app)
        .get("/api/v1/auth/admin/session")
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=invalid-token`);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHENTICATED");
    });
  });

  describe("POST /api/v1/auth/admin/logout", () => {
    it("revokes session in DB and clears cookie with HTTP 204", async () => {
      const loginRes = await request(runtime.app)
        .post("/api/v1/auth/admin/login")
        .send({ email: `${fixture.actor.id}@example.test`, password: adminPassword });
      const cookie = extractCookie(loginRes, ADMIN_SESSION_COOKIE_NAME);
      expect(cookie).toBeDefined();

      const logoutRes = await request(runtime.app)
        .post("/api/v1/auth/admin/logout")
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);

      expect(logoutRes.status).toBe(204);

      // Verify cookie is cleared (expiry in past or empty)
      const clearedCookie = logoutRes.headers["set-cookie"];
      expect(clearedCookie).toBeDefined();
      const rawCleared = Array.isArray(clearedCookie) ? clearedCookie[0]! : clearedCookie!;
      expect(rawCleared).toContain(`${ADMIN_SESSION_COOKIE_NAME}=;`);

      // Verify revoked session can no longer be used
      const sessionRes = await request(runtime.app)
        .get("/api/v1/auth/admin/session")
        .set("Cookie", `${ADMIN_SESSION_COOKIE_NAME}=${cookie}`);
      expect(sessionRes.status).toBe(401);
      expect(sessionRes.body.code).toBe("UNAUTHENTICATED");
    });

    it("returns 401 UNAUTHENTICATED when attempting logout without credentials", async () => {
      const res = await request(runtime.app).post("/api/v1/auth/admin/logout");
      expect(res.status).toBe(401);
      expect(res.body.code).toBe("UNAUTHENTICATED");
    });
  });
});
