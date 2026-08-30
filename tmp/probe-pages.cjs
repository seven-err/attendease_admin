const fs = require("fs");
const { createClient } = require("@supabase/supabase-js");
for (const line of fs
  .readFileSync(__dirname + "/../.env.local", "utf8")
  .split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2];
}
const admin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

(async () => {
  const { data, error } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email: "attendease@admin.com",
  });
  if (error) {
    console.log("err", error.message);
    process.exit(1);
  }
  const r = await fetch(data.properties.action_link, { redirect: "manual" });
  const frag = (r.headers.get("location") ?? "").split("#")[1] ?? "";
  const params = new URLSearchParams(frag);
  const accessToken = params.get("access_token");
  const refreshToken = params.get("refresh_token");
  if (!accessToken) {
    console.log("no token");
    process.exit(1);
  }

  // @supabase/ssr stores the session as base64url-encoded JSON in
  // sb-<ref>-auth-token (chunked if large).
  const session = {
    access_token: accessToken,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    refresh_token: refreshToken,
    user: undefined,
  };
  const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
  const cookieName = "sb-epojiwsdieficbyhqoqp-auth-token";
  const cookie = `${cookieName}=${payload}; Path=/`;

  async function probe(path) {
    const started = Date.now();
    const res = await fetch("http://localhost:3001" + path, {
      headers: { Cookie: cookie },
      redirect: "manual",
    });
    const html = await res.text();
    const ms = Date.now() - started;
    console.log(
      path.padEnd(14),
      res.status,
      String(html.length).padStart(7) + " bytes",
      ms + "ms"
    );
    // Look for markers
    const markers = [
      "This page could not be found",
      "application error",
      "Unhandled Runtime",
      "Loading roster",
      "No sessions found",
      "No records",
      "PageSkeleton",
      "animate-pulse",
      "Day 4 Attendance",
      "Attendance Session",
    ];
    const found = markers.filter((m) => html.includes(m));
    if (found.length) console.log("   markers:", found.join(", "));
    if (res.status >= 400 || html.length < 2000) {
      console.log(
        "   head:",
        html.replace(/\s+/g, " ").slice(0, 300)
      );
    }
  }

  await probe("/dashboard");
  await probe("/sessions");
  await probe("/attendance");
  await probe("/reports");
})();
