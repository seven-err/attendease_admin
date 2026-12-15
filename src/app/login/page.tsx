"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { login } from "@/app/login/actions";
import { ArrowRight, Eye, EyeOff, GraduationCap, Lock, Mail } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { safeReturnPath } from "@/lib/auth-return-path";

function LoginError({ error }: { error: string | null }) {
  const params = useSearchParams();
  const message = error ?? (params.get("error") === "portal_access_denied"
    ? "Access denied. Admin credentials required."
    : null);
  return message ? <p className="alert alert-error" role="alert">{message}</p> : null;
}

export default function LoginPage() {
  const router = useRouter();
  const [showPassword, setShowPassword] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError("");
    setLoading(true);

    const formData = new FormData(e.currentTarget);
    try {
      const result = await login(formData);

      if (!result.success) {
        setError(result.error);
        setLoading(false);
        return;
      }

      const next = new URLSearchParams(window.location.search).get("next");
      // The action has already set the cookies. Refreshing /login here races
      // its auth redirect against navigation to the destination.
      router.replace(safeReturnPath(next));
    } catch {
      setError("Unable to sign in. Check your connection and try again.");
      setLoading(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background px-6 py-16">
      <div
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--maroon-light)_0%,_transparent_50%)] opacity-60"
        aria-hidden
      />
      <div
        className="pointer-events-none absolute -right-24 -top-24 size-72 rounded-full bg-maroon/5 blur-3xl"
        aria-hidden
      />

      <div className="card relative w-full max-w-[420px] p-8 shadow-md">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-xl bg-maroon shadow-sm">
            <GraduationCap className="size-7 text-white" aria-hidden />
          </div>
          <h1 className="text-3xl font-bold tracking-tight text-maroon-dark">
            AttendEase
          </h1>
          <p className="mt-1.5 text-sm text-text-secondary">
            Campus &amp; Department Admin Portal
          </p>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <Suspense fallback={null}>
            <LoginError error={error} />
          </Suspense>

          <div>
            <label htmlFor="email" className="label-field">
              Email Address
            </label>
            <div className="relative">
              <Mail
                className="pointer-events-none absolute left-3 top-1/2 size-[18px] -translate-y-1/2 text-text-muted"
                aria-hidden
              />
              <input
                id="email"
                name="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@institution.edu"
                required
                autoComplete="email"
                className="input-field pl-10"
              />
            </div>
          </div>

          <div>
            <label htmlFor="password" className="label-field">
              Password
            </label>
            <div className="relative">
              <Lock
                className="pointer-events-none absolute left-3 top-1/2 size-[18px] -translate-y-1/2 text-text-muted"
                aria-hidden
              />
              <input
                id="password"
                name="password"
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="current-password"
                className="input-field px-10"
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                className="btn-icon absolute right-1 top-1/2 -translate-y-1/2"
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? (
                  <EyeOff className="size-[18px]" />
                ) : (
                  <Eye className="size-[18px]" />
                )}
              </button>
            </div>
          </div>

          <Button
            type="submit"
            disabled={loading}
            className="mt-1 h-[42px] w-full bg-maroon-dark hover:bg-maroon"
          >
            {loading ? "Signing in..." : "Sign in"}
            {!loading && <ArrowRight className="size-[18px]" aria-hidden />}
          </Button>
        </form>

        <div className="mt-6 text-center">
          <Link href="/forgot-password" className="link-brand text-sm">
            Forgot password?
          </Link>
        </div>

        <div className="mt-6 border-t border-border-subtle pt-4 text-center">
          <p className="text-xs leading-relaxed text-text-muted">
            Secure institutional access only. Activity is monitored.
          </p>
        </div>
      </div>
    </div>
  );
}
