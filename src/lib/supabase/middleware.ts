import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { safeReturnPath } from "@/lib/auth-return-path";

const PORTAL_ROLES = new Set(["admin", "department_admin"]);

const PROTECTED_PREFIXES = [
  "/dashboard",
  "/students",
  "/sessions",
  "/checkers",
  "/reports",
  "/settings",
  "/departments",
  "/users",
  "/attendance",
  "/qr",
  "/import",
  "/audit",
  "/profile",
];

export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  function redirectWithSession(url: URL) {
    const response = NextResponse.redirect(url);
    for (const cookie of supabaseResponse.cookies.getAll()) {
      response.cookies.set(cookie);
    }
    for (const header of ["cache-control", "expires", "pragma"]) {
      const value = supabaseResponse.headers.get(header);
      if (value) response.headers.set(header, value);
    }
    return response;
  }

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          );
          Object.entries(headers).forEach(([name, value]) =>
            supabaseResponse.headers.set(name, value)
          );
        },
      },
    }
  );

  let user: Awaited<
    ReturnType<typeof supabase.auth.getUser>
  >["data"]["user"] = null;

  try {
    ({
      data: { user },
    } = await supabase.auth.getUser());
  } catch {
    // Supabase unreachable — treat as signed out so pages still load.
  }

  const pathname = request.nextUrl.pathname;

  const isAuthPage =
    pathname === "/login" ||
    pathname.startsWith("/forgot-password") ||
    pathname.startsWith("/reset-password");

  const isProtected = PROTECTED_PREFIXES.some((prefix) =>
    pathname.startsWith(prefix)
  );

  if (!user && isProtected) {
    const url = request.nextUrl.clone();
    const returnPath = safeReturnPath(`${pathname}${request.nextUrl.search}`);
    url.pathname = "/login";
    url.search = "";
    url.searchParams.set("next", returnPath);
    return redirectWithSession(url);
  }

  if (user && (isProtected || isAuthPage)) {
    const { data: profile, error } = await supabase
      .from("users")
      .select("role, status, department")
      .eq("id", user.id)
      .maybeSingle();

    // A failed lookup is not a revoked account. The server auth check will
    // surface a service error without signing out or bouncing back to login.
    if (error) return supabaseResponse;

    const isPortalUser =
      Boolean(profile) &&
      PORTAL_ROLES.has(profile!.role) &&
      profile!.status === "active" &&
      (profile!.role !== "department_admin" ||
        Boolean(profile!.department?.trim()));

    if (isProtected && !isPortalUser) {
      await supabase.auth.signOut();
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      url.search = "";
      url.searchParams.set("error", "portal_access_denied");
      return redirectWithSession(url);
    }

    if (pathname === "/login" && request.method === "GET" && isPortalUser) {
      const url = new URL(
        safeReturnPath(request.nextUrl.searchParams.get("next")),
        request.url
      );
      return redirectWithSession(url);
    }
  }

  return supabaseResponse;
}
