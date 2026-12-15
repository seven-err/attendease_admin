import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import nextServer from "next/server.js";

const { NextRequest } = nextServer;
const loadDependency = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
function load(file, mocks = {}) {
  let source = fs.readFileSync(path.join(root, file), "utf8");
  if (process.env.TEST_GIT_BASELINE === "1" && file !== "src/lib/auth-return-path.ts") {
    source = execFileSync("git", ["show", "HEAD:" + file], { cwd: root, encoding: "utf8" });
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const loadedModule = { exports: {} };
  const localRequire = (name) => {
    if (Object.hasOwn(mocks, name)) return mocks[name];
    if (name.startsWith("@/")) return load("src/" + name.slice(2) + ".ts", mocks);
    return loadDependency(name);
  };
  vm.runInNewContext(compiled, { module: loadedModule, exports: loadedModule.exports, require: localRequire, process, URL, console, Error });
  return loadedModule.exports;
}

const portal = { id: "portal-user", full_name: "Test Admin", email: "test@example.com", role: "admin", status: "active", department: null };
const cacheHeaders = { "Cache-Control": "private, no-cache, no-store", Expires: "0", Pragma: "no-cache" };
function sessionScenario({ user = { id: portal.id }, profile = portal, profileError = null, refresh = false, authError = null } = {}) {
  let signedOut = false;
  const { updateSession } = load("src/lib/supabase/middleware.ts", {
    "@supabase/ssr": {
      createServerClient(_url, _key, options) {
        return {
          auth: {
            async getUser() {
              if (refresh) options.cookies.setAll([{ name: "session", value: "refreshed", options: { path: "/", httpOnly: true } }], cacheHeaders);
              return { data: { user }, error: authError };
            },
            async signOut() {
              signedOut = true;
              options.cookies.setAll([{ name: "session", value: "", options: { path: "/", maxAge: 0 } }], cacheHeaders);
              return { error: null };
            },
          },
          from() {
            const query = {
              select() { return query; }, eq() { return query; },
              async maybeSingle() { return { data: profile, error: profileError }; },
            };
            return query;
          },
        };
      },
    },
  });
  return { updateSession, signedOut: () => signedOut };
}
function request(route, method = "GET") { return new NextRequest("http://localhost:3000" + route, { method }); }

const { safeReturnPath } = load("src/lib/auth-return-path.ts");
test("return path keeps page filters while dropping nested login parameters", () => {
  assert.equal(safeReturnPath("/reports?department=CCS&next=%2Fdashboard"), "/reports?department=CCS");
});
test("return path rejects external and auth-loop destinations", () => {
  for (const destination of [null, "https://example.com", "//example.com", "/\\example.com", "/login?next=/login", "/reset-password", "/forgot-password"]) {
    assert.equal(safeReturnPath(destination), "/dashboard");
  }
});
test("signed-out dashboard redirects without nesting next parameters", async () => {
  const { updateSession } = sessionScenario({ user: null });
  const response = await updateSession(request("/dashboard?next=%2Fdashboard"));
  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), "http://localhost:3000/login?next=%2Fdashboard");
});
test("login redirect preserves refreshed cookies and cache headers", async () => {
  const { updateSession } = sessionScenario({ refresh: true });
  const response = await updateSession(request("/login"));
  assert.equal(response.headers.get("location"), "http://localhost:3000/dashboard");
  assert.equal(response.cookies.get("session")?.value, "refreshed");
  assert.equal(response.headers.get("cache-control"), cacheHeaders["Cache-Control"]);
  assert.equal(response.headers.get("expires"), "0");
  assert.equal(response.headers.get("pragma"), "no-cache");
});
test("login redirect leaves its next parameter behind", async () => {
  const { updateSession } = sessionScenario();
  const response = await updateSession(request("/login?next=%2Fdashboard"));
  assert.equal(response.headers.get("location"), "http://localhost:3000/dashboard");
});
test("login redirect respects the intended protected page and its filters", async () => {
  const { updateSession } = sessionScenario();
  const response = await updateSession(request("/login?next=%2Freports%3Fdepartment%3DCCS"));
  assert.equal(response.headers.get("location"), "http://localhost:3000/reports?department=CCS");
});
test("authenticated login POST reaches the action instead of being redirected", async () => {
  const { updateSession } = sessionScenario();
  const response = await updateSession(request("/login?next=%2Fdashboard", "POST"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("location"), null);
});
test("revoked portal access clears browser session cookies on redirect", async () => {
  const scenario = sessionScenario({ profile: { ...portal, status: "inactive" } });
  const response = await scenario.updateSession(request("/dashboard?next=%2Fdashboard"));
  assert.equal(scenario.signedOut(), true);
  assert.equal(response.headers.get("location"), "http://localhost:3000/login?error=portal_access_denied");
  assert.equal(response.cookies.get("session")?.maxAge, 0);
});
test("profile outage does not revoke a valid session", async () => {
  const scenario = sessionScenario({ profile: null, profileError: { message: "upstream unavailable" } });
  const response = await scenario.updateSession(request("/dashboard"));
  assert.equal(scenario.signedOut(), false);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("location"), null);
});
test("password recovery remains accessible with an existing session", async () => {
  const { updateSession } = sessionScenario();
  const response = await updateSession(request("/reset-password"));
  assert.equal(response.status, 200);
});
test("department admin without department remains denied", async () => {
  const scenario = sessionScenario({ profile: { ...portal, role: "department_admin" } });
  const response = await scenario.updateSession(request("/dashboard"));
  assert.equal(response.status, 307);
  assert.equal(scenario.signedOut(), true);
});

function profileScenario({ user = { id: portal.id, email: portal.email }, profile = portal, error = null, authError = null, throwAuth = false } = {}) {
  return load("src/lib/auth.ts", {
    react: { cache: (callback) => callback },
    "@/lib/supabase/server": {
      async createClient() {
        return {
          auth: { async getUser() {
            if (throwAuth) throw new Error("network unavailable");
            return { data: { user }, error: authError };
          } },
          from() {
            const query = {
              select() { return query; }, eq() { return query; }, in() { return query; },
              async maybeSingle() { return { data: profile, error }; },
            };
            return query;
          },
        };
      },
    },
  }).getPortalProfile;
}
test("server profile lookup distinguishes database outage from signed out", async () => {
  await assert.rejects(profileScenario({ error: { message: "database unavailable" } }), /Unable to load your profile/);
});
test("server auth outage becomes a recoverable error instead of a login redirect", async () => {
  await assert.rejects(profileScenario({ user: null, authError: { status: 503 } }), /Unable to verify your session/);
  await assert.rejects(profileScenario({ throwAuth: true }), /network unavailable/);
});
test("missing or invalid sessions still resolve as signed out", async () => {
  assert.equal(await profileScenario({ user: null })(), null);
  assert.equal(await profileScenario({ user: null, authError: { status: 401 } })(), null);
});
test("valid active admin profile still loads", async () => {
  const profile = await profileScenario()();
  assert.equal(profile.id, portal.id);
  assert.equal(profile.role, "admin");
  assert.ok(profile.permissions.length > 0);
});
