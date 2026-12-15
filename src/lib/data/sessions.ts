import { SessionWithStats } from "@/lib/attendeaseTypes";
import { emptyLogCounts } from "@/lib/data/session-stats";
import {
  getScopedSessionCounts,
  type SessionUserMeta,
} from "@/lib/data/session-attendance";
import {
  coercePenaltyPhp,
  resolveIncompletePenaltyPhp,
} from "@/lib/penalties";
import { createClient } from "@/lib/supabase/server";

const DEFAULT_SESSION_LIMIT = 200;

type SessionRow = SessionWithStats & {
  main_sessions?: { name: string } | { name: string }[] | null;
};

function resolveMainSessionName(
  row: SessionRow
): string | null {
  if (row.main_session_name) return row.main_session_name;
  const joined = row.main_sessions;
  if (!joined) return null;
  if (Array.isArray(joined)) return joined[0]?.name ?? null;
  return joined.name ?? null;
}

function mapSessionRow(
  session: SessionRow,
  checkerName: string | null,
  counts = emptyLogCounts()
): SessionWithStats {
  // Drop the joined relation object from the mapped row.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { main_sessions, ...rest } = session;

  return {
    ...rest,
    main_session_id: session.main_session_id ?? null,
    main_session_name: resolveMainSessionName(session),
    checker_name: checkerName,
    penalty_late_php: coercePenaltyPhp(session.penalty_late_php),
    penalty_absent_php: coercePenaltyPhp(session.penalty_absent_php),
    penalty_incomplete_php: resolveIncompletePenaltyPhp(
      session.penalty_absent_php,
      session.penalty_incomplete_php
    ),
    present_count: counts.present,
    late_count: counts.late,
    late_excused_count: counts.lateExcused,
    absent_count: counts.absent,
  };
}

/**
 * Lightweight session list without attendance counts (used by views like the
 * Attendance page sidebar that only need session metadata and penalty rates).
 */
export async function getSessionsList(
  limit = DEFAULT_SESSION_LIMIT
): Promise<SessionWithStats[]> {
  const supabase = await createClient();

  const { data: sessions, error } = await supabase
    .from("attendance_sessions")
    .select("*, main_sessions(name)")
    .neq("status", "Trashed")
    .order("date", { ascending: false })
    .order("start_time", { ascending: false })
    .limit(limit);

  if (error || !sessions?.length) return [];

  return (sessions as SessionRow[]).map((session) =>
    mapSessionRow(session, null)
  );
}

export async function getSessions(
  limit = DEFAULT_SESSION_LIMIT
): Promise<SessionWithStats[]> {
  const supabase = await createClient();

  const { data: sessions, error } = await supabase
    .from("attendance_sessions")
    .select("*, main_sessions(name)")
    .neq("status", "Trashed")
    .order("date", { ascending: false })
    .order("start_time", { ascending: false })
    .limit(limit);

  if (error || !sessions?.length) return [];

  const typedSessions = sessions as SessionRow[];
  const userIds = [
    ...new Set(
      typedSessions
        .flatMap((session) => [session.assigned_checker_id, session.created_by])
        .filter((id): id is string => Boolean(id))
    ),
  ];

  // Fetch user names + checker audience/scope in a single query so
  // getScopedSessionCounts does not re-query attendance_sessions or users.
  const usersById = new Map<string, SessionUserMeta>();
  if (userIds.length > 0) {
    const { data: users } = await supabase
      .from("users")
      .select("id, full_name, checker_scope, checker_audience")
      .in("id", userIds);

    for (const user of (users ?? []) as SessionUserMeta[]) {
      usersById.set(user.id, user);
    }
  }

  const logCounts = await getScopedSessionCounts(
    typedSessions.map((session) => ({
      id: session.id,
      department: session.department,
      course: session.course,
      year_level: session.year_level,
      created_by: session.created_by ?? null,
      assigned_checker_id: session.assigned_checker_id ?? null,
    })),
    { usersById }
  );

  return typedSessions.map((session) => {
    const counts = logCounts.get(session.id) ?? emptyLogCounts();
    const checkerName = session.assigned_checker_id
      ? (usersById.get(session.assigned_checker_id)?.full_name ?? null)
      : null;
    return mapSessionRow(session, checkerName, counts);
  });
}
