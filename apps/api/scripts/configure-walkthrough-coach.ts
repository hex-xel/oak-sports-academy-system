import { existsSync, readFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { randomUUID } from "node:crypto";
import { registrationDevelopmentUrl } from "./helpers/registration-development-target.js";

type Coach = { id: string; displayName: string; active: boolean; version: number; heldClasses: number };
const base = "http://127.0.0.1:4000/api/v1";
let token: string | undefined;
let applied = 0;
let stage = "private development report";
async function request(path: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(`${base}${path}`, { method, redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}
try {
  const args = process.argv.slice(2);
  if (process.env.NODE_ENV === "production" || args.length !== 1 || !["--review", "--apply"].includes(args[0]!)) throw new Error();
  for (const name of [".env", ".env.seed"]) { const path = new URL(`../${name}`, import.meta.url); if (existsSync(path)) loadEnvFile(path); }
  if (process.env.NODE_ENV !== "development") throw new Error();
  registrationDevelopmentUrl(process.env.DIRECT_URL, "postgres");
  const report = JSON.parse(readFileSync(new URL("../../../output/private-walkthrough-fixtures/roster.json", import.meta.url), "utf8")) as {
    inspectedAt: string; missingMigrations: string[]; accounts: { alias: string; email: string | null }[];
    prerequisites: { coachRecords?: Coach[] };
  };
  const stamp = Date.parse(report.inspectedAt);
  const records = report.prerequisites?.coachRecords;
  if (!records || !Number.isFinite(stamp) || stamp > Date.now() || Date.now() - stamp > 86_400_000 || report.missingMigrations.length) throw new Error();
  const active = records.filter(coach => coach.active);
  const held = active.filter(coach => coach.heldClasses > 0);
  stage = "single coach with current/future classes";
  if (!active.length || held.length > 1) throw new Error();
  const named = active.filter(coach => coach.displayName === "Coach John");
  if (named.length > 1) throw new Error();
  const keeper = held[0] ?? named[0] ?? active[0]!;
  const changes = [
    ...(keeper.displayName === "Coach John" ? [] : [{ ...keeper, displayName: "Coach John", active: true }]),
    ...active.filter(coach => coach.id !== keeper.id).map(coach => ({ ...coach, active: false })),
  ];
  console.log(`Keep coach record ${keeper.id} as Coach John. Existing session/availability IDs and history are preserved.`);
  console.table(changes.map(coach => ({ id: coach.id, name: coach.displayName, active: coach.active, expectedVersion: coach.version })));
  if (args[0] === "--review") {
    console.log("Review only. No login or database change. Apply uses your normal Admin login and existing audited configuration API.");
  } else if (!changes.length) {
    console.log("Coach John is already the sole active coach. Nothing changed.");
  } else {
    stage = "normal Admin login to local development API";
    const email = report.accounts.find(row => row.alias === "Admin")?.email;
    const password = process.env.WALKTHROUGH_ADMIN_PASSWORD ?? process.env.SEED_PASSWORD;
    if (!email || !password) throw new Error();
    const login = await request("/auth/admin/login", "POST", { email, password });
    if (!login.ok) throw new Error();
    const cookie = login.headers.getSetCookie().find(value => value.startsWith("oak_admin_session="));
    token = cookie?.match(/^oak_admin_session=([^;]+)/)?.[1];
    if (!token) throw new Error();
    stage = "local API matches reviewed resource IDs and versions";
    const response = await request("/admin/schedule/config?kind=coach&limit=50");
    if (!response.ok) throw new Error();
    const page = await response.json() as { items: Coach[]; nextCursor: string | null };
    if (page.nextCursor || page.items.length !== records.length || records.some(coach => !page.items.some(row =>
      row.id === coach.id && row.version === coach.version && row.active === coach.active && row.displayName === coach.displayName))) throw new Error();
    stage = "audited versioned coach configuration";
    for (const coach of changes) {
      const saved = await request(`/admin/schedule/coaches/${coach.id}`, "PATCH", {
        operationId: randomUUID(), expectedVersion: coach.version, displayName: coach.displayName, active: coach.active,
      });
      if (!saved.ok) throw new Error();
      applied += 1;
    }
    console.log(`Applied ${applied} audited resource updates. Coach John is the sole active coach. No classes were reassigned or cancelled. Rerun fixture inspection.`);
  }
} catch {
  console.error(`Coach configuration refused/failed at ${stage}. Applied resource updates: ${applied}. Prior successful updates are preserved; rerun inspection before retrying. If Admin login failed, set the existing Admin password privately as WALKTHROUGH_ADMIN_PASSWORD in .env.seed. No passwords or session tokens are logged.`);
  process.exitCode = 1;
} finally {
  if (token) {
    try { await request("/auth/admin/logout", "POST", {}); }
    catch { console.error("Could not confirm logout of this script's temporary Admin session; use Admin session management if needed."); }
  }
}
