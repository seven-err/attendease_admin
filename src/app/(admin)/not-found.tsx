import Link from "next/link";
import {
  BarChart3,
  Clock,
  Compass,
  FileText,
  Home,
  UserCheck,
  Users,
} from "lucide-react";
import { BackButton } from "@/components/ui/BackButton";
import { PageHeader } from "@/components/ui/PageHeader";

const shortcuts = [
  { label: "Dashboard", href: "/dashboard", icon: Home },
  { label: "Attendance", href: "/attendance", icon: FileText },
  { label: "Sessions", href: "/sessions", icon: Clock },
  { label: "Students & Staff", href: "/students", icon: Users },
  { label: "Checkers", href: "/checkers", icon: UserCheck },
  { label: "Reports", href: "/reports", icon: BarChart3 },
];

export default function AdminNotFound() {
  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 sm:p-6 lg:p-8">
      <PageHeader
        title="Page or Record Not Found"
        description="The view, roster, or resource you requested could not be located."
      />

      <div className="card overflow-hidden border-border bg-surface shadow-sm">
        <div className="h-1 w-full bg-maroon" />

        <div className="p-6 sm:p-10 text-center">
          <div className="mx-auto mb-4 flex size-16 items-center justify-center rounded-2xl bg-maroon-light text-maroon shadow-inner">
            <Compass className="size-8" aria-hidden />
          </div>

          <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-maroon-muted bg-maroon-light/60 px-3 py-0.5 text-xs font-bold uppercase tracking-wide text-maroon">
            Error 404
          </div>

          <h3 className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">
            Resource unavailable or not found
          </h3>

          <p className="mx-auto mt-2 max-w-md text-sm text-text-secondary leading-relaxed">
            The session, profile, or data record you are looking for may have
            been removed, archived, or you may lack sufficient permissions.
          </p>

          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <Link href="/dashboard" className="btn btn-primary">
              <Home className="size-4 shrink-0" aria-hidden />
              <span>Back to Overview</span>
            </Link>

            <BackButton
              fallbackHref="/dashboard"
              className="btn btn-secondary"
            />
          </div>

          <div className="mt-8 border-t border-border-subtle pt-6 text-left">
            <p className="mb-3 text-xs font-bold uppercase tracking-wider text-text-muted">
              Quick Navigation
            </p>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              {shortcuts.map(({ label, href, icon: Icon }) => (
                <Link
                  key={href}
                  href={href}
                  className="flex items-center gap-2 rounded-lg border border-border-subtle bg-surface-raised px-3 py-2 text-xs font-semibold text-text-secondary transition-colors hover:border-border-warm hover:bg-maroon-light/40 hover:text-maroon"
                >
                  <Icon className="size-3.5 shrink-0 text-maroon" aria-hidden />
                  <span className="truncate">{label}</span>
                </Link>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
