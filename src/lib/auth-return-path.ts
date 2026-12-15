/** Keep login destinations local and prevent auth pages from redirecting in circles. */
export function safeReturnPath(next: string | null): string {
  if (!next?.startsWith("/") || next.startsWith("//") || next.includes("\\")) {
    return "/dashboard";
  }

  const url = new URL(next, "http://localhost");
  if (
    ["/login", "/forgot-password", "/reset-password"].some(
      (path) => url.pathname === path || url.pathname.startsWith(path + "/")
    )
  ) {
    return "/dashboard";
  }

  // Keep real page filters, but leave the login-only parameter behind.
  url.searchParams.delete("next");
  return url.pathname + url.search + url.hash;
}
