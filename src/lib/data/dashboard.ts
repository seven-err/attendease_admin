import {
  DashboardStats,
  RecentActivityRow,
  RecentSessionRow,
} from "@/lib/attendeaseTypes";
import { getCheckerNameMap } from "@/lib/data/session-helpers";
import { manilaDayBounds, todayDateString } from "@/lib/format";
import { CHECKER_ROLE } from "@/lib/constants";
import { createClient, SupabaseServerClient } from "@/lib/supabase/server";

async function fetchDashboardStats(
  supabase: SupabaseServerClient,
  today: string
): Promise<DashboardStats> {
  const { start, end } = manilaDayBounds(today);

  const [checkers, students, openSessions, timeInScans, timeOutOnlyScans] =
    await Promise.all([
      supabase
        .from("users")
        .select("id", { count: "exact", head: true })
        .eq("role", CHECKER_ROLE)
        .eq("status", "active"),
      supabase.from("students").select("id", { count: "exact", head: true }),
      supabase
        .from("attendance_sessions")
        .select("id", { count: "exact", head: true })
        .eq("status", "Open")
        .eq("date", today),
      supabase
        .from("attendance_logs")
        .select("id", { count: "exact", head: true })
        .gte("scanned_at", start)
        .lte("scanned_at", end),
      supabase
        .from("attendance_logs")
        .select("id", { count: "exact", head: true })
        .is("scanned_at", null)
        .gte("time_out_at", start)
        .lte("time_out_at", end),
    ]);

  return {
    activeCheckers: checkers.count ?? 0,
    totalStudents: students.count ?? 0,
    openSessionsToday: openSessions.count ?? 0,
    scansToday: (timeInScans.count ?? 0) + (timeOutOnlyScans.count ?? 0),
  };
}

export async function getDashboardStats(): Promise<DashboardStats> {
  const supabase = await createClient();
  return fetchDashboardStats(supabase, todayDateString());
}

export async function getRecentSessionSummaries(
  limit = 5
): Promise<RecentSessionRow[]> {
  const supabase = await createClient();

  const { data: sessions, error } = await supabase
    .from("attendance_sessions")
    .select(
      "id, title, date, start_time, end_time, department, status, assigned_checker_id"
    )
    .order("date", { ascending: false })
    .order("start_time", { ascending: false })
    .limit(limit);

  if (error || !sessions?.length) return [];

  const checkerIds = [
    ...new Set(
      sessions
        .map((session) => session.assigned_checker_id)
        .filter((id): id is string => Boolean(id))
    ),
  ];

  const checkerMap = await getCheckerNameMap(supabase, checkerIds);

  return sessions.map((session) => ({
    id: session.id,
    title: session.title,
    date: session.date,
    start_time: session.start_time,
    end_time: session.end_time,
    department: session.department,
    status: session.status,
    checker_name: session.assigned_checker_id
      ? (checkerMap.get(session.assigned_checker_id) ?? null)
      : null,
  }));
}

export async function getRecentActivity(
  limit = 5
): Promise<RecentActivityRow[]> {
  const supabase = await createClient();

  const { data: logs, error } = await supabase
    .from("attendance_logs")
    .select(
      "scanned_at, time_out_at, updated_at, students!attendance_logs_student_id_fkey(full_name), person:people!person_id(full_name), session:attendance_sessions!attendance_logs_session_id_fkey(title)"
    )
    .order("updated_at", { ascending: false })
    .limit(limit);

  if (error || !logs?.length) return [];

  return logs
    .map((log) => {
      const student = Array.isArray(log.students)
        ? log.students[0]
        : log.students;
      // Employee scans have no students row; resolve through people.
      const person = Array.isArray(log.person) ? log.person[0] : log.person;
      const session = Array.isArray(log.session) ? log.session[0] : log.session;
      const scannedAt =
        log.scanned_at ?? log.time_out_at ?? log.updated_at ?? null;
      if (!scannedAt) return null;

      return {
        student_name:
          (student as { full_name: string } | null)?.full_name ??
          (person as { full_name: string } | null)?.full_name ??
          "Unknown",
        session_title:
          (session as { title: string } | null)?.title ?? "Unknown",
        scanned_at: scannedAt,
      };
    })
    .filter((row): row is RecentActivityRow => row !== null);
}
