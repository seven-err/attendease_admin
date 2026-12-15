import type { Metadata } from "next";
import Link from "next/link";
import {
  BarChart3,
  Clock,
  Compass,
  FileText,
  GraduationCap,
  Home,
  LogIn,
  UserCheck,
  Users,
} from "lucide-react";
import { BackButton } from "@/components/ui/BackButton";

export const metadata: Metadata = {
  title: "404 - Page Not Found | AttendEase Admin",
  description: "The requested page could not be found in AttendEase Admin.",
};

const quickLinks = [
  {
    title: "Overview",
    description: "Real-time statistics & attendance activity",
    href: "/dashboard",
    icon: Home,
  },
  {
    title: "Attendance Logs",
    description: "Inspect rosters, time entries & penalties",
    href: "/attendance",
    icon: FileText,
  },
  {
    title: "Sessions",
    description: "Manage main sessions & sub-sessions",
    href: "/sessions",
    icon: Clock,
  },
  {
    title: "Students & Staff",
    description: "Manage campus people & academic records",
    href: "/students",
    icon: Users,
  },
  {
    title: "Checkers",
    description: "Manage scanning devices, credentials & PINs",
    href: "/checkers",
    icon: UserCheck,
  },
  {
    title: "Reports & Exports",
    description: "Export summary & detailed attendance files",
    href: "/reports",
    icon: BarChart3,
  },
];

export default function RootNotFound() {
  return (
    <div className="relative flex min-h-dvh flex-col justify-between overflow-x-hidden bg-background px-4 py-8 sm:px-6 lg:px-8">
      {/* Ambient background decoration */}
      <div
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--maroon-light)_0%,_transparent_60%)] opacity-70"
        aria-hidden
      />
      <div
        className="pointer-events-none absolute -right-24 -top-24 size-80 rounded-full bg-maroon/5 blur-3xl"
        aria-hidden
      />
      <div
        className="pointer-events-none absolute -bottom-24 -left-24 size-80 rounded-full bg-maroon/5 blur-3xl"
        aria-hidden
      />

      {/* Top brand header */}
      <header className="relative z-10 mx-auto w-full max-w-4xl">
        <div className="flex items-center justify-between gap-4 border-b border-border-subtle pb-4">
          <Link
            href="/dashboard"
            className="group flex items-center gap-3 transition-opacity hover:opacity-90"
          >
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-maroon text-white shadow-sm transition-transform group-hover:scale-105">
              <GraduationCap className="size-5" aria-hidden />
            </div>
            <div>
              <p className="text-lg font-bold tracking-tight text-maroon">
                AttendEase
              </p>
              <p className="text-xs font-medium text-text-muted">
                Admin Management Portal
              </p>
            </div>
          </Link>

          <Link
            href="/login"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-text-secondary transition-colors hover:border-border-warm hover:text-foreground"
          >
            <LogIn className="size-3.5" aria-hidden />
            <span>Login Portal</span>
          </Link>
        </div>
      </header>

      {/* Central hero card */}
      <main className="relative z-10 mx-auto my-8 w-full max-w-3xl">
        <div className="card overflow-hidden border-border bg-surface shadow-md">
          {/* Card Top Accent Bar */}
          <div className="h-1.5 w-full bg-gradient-to-r from-maroon via-maroon-dark to-maroon" />

          <div className="p-6 sm:p-10 text-center">
            {/* Visual Icon & 404 Status */}
            <div className="mx-auto mb-5 flex size-20 items-center justify-center rounded-2xl bg-maroon-light text-maroon shadow-inner">
              <Compass className="size-10 animate-pulse" aria-hidden />
            </div>

            <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-maroon-muted bg-maroon-light/60 px-3 py-1 text-xs font-bold uppercase tracking-wider text-maroon">
              <span className="inline-block size-2 rounded-full bg-maroon" />
              Error 404 • Page Not Found
            </div>

            <h1 className="text-3xl font-extrabold tracking-tight text-foreground sm:text-4xl">
              We couldn&apos;t find that page
            </h1>

            <p className="mx-auto mt-3 max-w-lg text-sm text-text-secondary sm:text-base leading-relaxed">
              The page, session roster, or administrative record you are trying
              to reach does not exist, has been archived, or was moved.
            </p>

            {/* Primary Action Buttons */}
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Link
                href="/dashboard"
                className="btn btn-primary shadow-sm hover:scale-[1.02] active:scale-[0.98] transition-all"
              >
                <Home className="size-4 shrink-0" aria-hidden />
                <span>Back to Dashboard</span>
              </Link>

              <BackButton
                fallbackHref="/dashboard"
                className="btn btn-secondary hover:scale-[1.02] active:scale-[0.98] transition-all"
              />
            </div>

            {/* Quick Links Directory */}
            <div className="mt-10 border-t border-border-subtle pt-8 text-left">
              <p className="mb-4 text-xs font-bold uppercase tracking-wider text-text-muted">
                Frequently Accessed Sections
              </p>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {quickLinks.map((item) => {
                  const Icon = item.icon;
                  return (
                    <Link
                      key={item.href}
                      href={item.href}
                      className="group flex flex-col justify-between rounded-xl border border-border-subtle bg-surface-raised p-3.5 transition-all hover:border-border-warm hover:bg-maroon-light/40 hover:shadow-xs"
                    >
                      <div className="flex items-center gap-2.5">
                        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface text-maroon shadow-2xs group-hover:bg-maroon group-hover:text-white transition-colors">
                          <Icon className="size-4" aria-hidden />
                        </div>
                        <span className="text-sm font-semibold text-foreground group-hover:text-maroon transition-colors">
                          {item.title}
                        </span>
                      </div>
                      <p className="mt-2 text-xs text-text-muted line-clamp-1">
                        {item.description}
                      </p>
                    </Link>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="relative z-10 mx-auto w-full max-w-4xl text-center">
        <p className="text-xs text-text-muted">
          AttendEase Attendance Management System &bull; Need help? Contact
          your institution&apos;s system administrator.
        </p>
      </footer>
    </div>
  );
}
