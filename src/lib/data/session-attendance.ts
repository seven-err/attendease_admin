import { resolveAttendanceStatus, summarizeAttendanceStatuses } from "@/lib/attendance";
import { AttendanceSession, SessionAttendanceRow } from "@/lib/attendeaseTypes";
import { STAFF_ORG_UNITS } from "@/lib/constants";
import { getCheckerProfileNameMap } from "@/lib/data/session-helpers";
import {
  emptyLogCounts,
  type SessionLogCounts,
  type SessionLogCountsMap,
} from "@/lib/data/session-stats";
import { createClient } from "@/lib/supabase/server";

export type { SessionAttendanceRow };

type AcademicRecordRow = {
  department: string;
  course: string;
  year_level: string;
  created_at: string;
};

type StudentRow = {
  id: string;
  student_number: string;
  full_name: string;
  student_academic_records:
    | AcademicRecordRow[]
    | AcademicRecordRow
    | null;
};

type AttendanceLogRow = {
  id: string;
  student_id: string | null;
  person_id: string | null;
  checker_id: string | null;
  scanned_at: string | null;
  time_out_at: string | null;
  attendance_status: string | null;
  device_id: string | null;
};

type AttendanceLogCountRow = {
  session_id: string;
  student_id: string | null;
  person_id: string | null;
  scanned_at: string | null;
  time_out_at: string | null;
  attendance_status: string | null;
  device_id: string | null;
};

type SessionScope = Pick<
  AttendanceSession,
  "department" | "course" | "year_level"
>;

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

const STUDENT_PAGE_SIZE = 1000;
/**
 * Keep `.in(id, …)` chunks small. Large UUID lists (≈200–400+) make the
 * PostgREST URL fail and return an empty list — the same failure mode
 * fixed for students.ts via !inner. Session rosters still need an unfiltered
 * academic embed so "latest record" matching stays correct, so we chunk
 * instead of switching to !inner.
 */
const STUDENT_ID_CHUNK_SIZE = 50;
const SESSION_ID_CHUNK_SIZE = 50;
const LOG_PAGE_SIZE = 1000;
const ACADEMIC_ID_PAGE_SIZE = 1000;

const STUDENT_ROSTER_SELECT = `
  id,
  student_number,
  full_name,
  student_academic_records (
    department,
    course,
    year_level,
    created_at
  )
`;

const LOG_COUNT_SELECT =
  "session_id, student_id, person_id, scanned_at, time_out_at, attendance_status, device_id";

const LOG_ROSTER_SELECT =
  "id, student_id, person_id, checker_id, scanned_at, time_out_at, attendance_status, device_id";

function pickLatestAcademic(
  records: StudentRow["student_academic_records"]
): AcademicRecordRow | undefined {
  const list = Array.isArray(records)
    ? records
    : records
      ? [records]
      : [];

  return list.reduce<AcademicRecordRow | undefined>((latest, record) => {
    if (!latest || record.created_at > latest.created_at) return record;
    return latest;
  }, undefined);
}

/**
 * Session scope values may be single ("4th Year") or comma-separated multi
 * targets ("1st Year, 2nd Year, 3rd Year") written by the checker app.
 */
function splitScopeValues(
  value: string | null | undefined
): string[] | null {
  const parts = (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : null;
}

function scopeFilterMatches(
  filter: string | null | undefined,
  value: string | null | undefined
): boolean {
  const wanted = splitScopeValues(filter);
  if (!wanted) return true;
  if (!value?.trim()) return false;
  const normalized = value.trim().toLowerCase();
  return wanted.some((part) => part.toLowerCase() === normalized);
}

function studentMatchesSession(
  academic: AcademicRecordRow | undefined,
  session: SessionScope
): boolean {
  if (!academic) return false;
  if (
    !scopeFilterMatches(session.department, academic.department) ||
    !scopeFilterMatches(session.course, academic.course) ||
    !scopeFilterMatches(session.year_level, academic.year_level)
  ) {
    return false;
  }
  return true;
}

function chunkIds(ids: string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    chunks.push(ids.slice(i, i + size));
  }
  return chunks;
}

function hasScopeFilter(session: SessionScope): boolean {
  return Boolean(session.department || session.course || session.year_level);
}

/**
 * Student IDs that have at least one academic row matching the session scope.
 * Paginated — a single unscoped-by-year department query can exceed the
 * PostgREST default 1000-row cap.
 */
async function getCandidateStudentIds(
  supabase: SupabaseClient,
  session: SessionScope
): Promise<string[] | null> {
  if (!hasScopeFilter(session)) {
    return null;
  }

  const studentIds = new Set<string>();
  let from = 0;

  while (true) {
    let query = supabase
      .from("student_academic_records")
      .select("student_id")
      .order("student_id", { ascending: true })
      .range(from, from + ACADEMIC_ID_PAGE_SIZE - 1);

    const departments = splitScopeValues(session.department);
    if (departments) query = query.in("department", departments);
    const courses = splitScopeValues(session.course);
    if (courses) query = query.in("course", courses);
    const yearLevels = splitScopeValues(session.year_level);
    if (yearLevels) query = query.in("year_level", yearLevels);

    const { data, error } = await query;
    if (error || !data?.length) break;

    for (const row of data) {
      if (row.student_id) studentIds.add(row.student_id as string);
    }

    if (data.length < ACADEMIC_ID_PAGE_SIZE) break;
    from += ACADEMIC_ID_PAGE_SIZE;
  }

  return [...studentIds];
}

async function fetchActiveStudentsByIds(
  supabase: SupabaseClient,
  studentIds: string[]
): Promise<StudentRow[]> {
  if (studentIds.length === 0) return [];

  const students: StudentRow[] = [];

  for (const ids of chunkIds(studentIds, STUDENT_ID_CHUNK_SIZE)) {
    const { data, error } = await supabase
      .from("students")
      .select(STUDENT_ROSTER_SELECT)
      .eq("student_status", "Active")
      .in("id", ids)
      .order("student_number", { ascending: true });

    if (error || !data) continue;
    students.push(...(data as StudentRow[]));
  }

  return students;
}

/**
 * Students referenced by scans, regardless of status. Keeps records visible
 * even when a scan falls outside the session scope (e.g. a guest from
 * another department) so no attendance record is ever lost.
 */
async function fetchStudentsByIdsWithoutStatusFilter(
  supabase: SupabaseClient,
  studentIds: string[]
): Promise<StudentRow[]> {
  if (studentIds.length === 0) return [];

  const students: StudentRow[] = [];

  for (const ids of chunkIds(studentIds, STUDENT_ID_CHUNK_SIZE)) {
    const { data, error } = await supabase
      .from("students")
      .select(STUDENT_ROSTER_SELECT)
      .in("id", ids)
      .order("student_number", { ascending: true });

    if (error || !data) continue;
    students.push(...(data as StudentRow[]));
  }

  return students;
}

async function fetchAllActiveStudents(
  supabase: SupabaseClient
): Promise<StudentRow[]> {
  const students: StudentRow[] = [];
  let from = 0;

  while (true) {
    const to = from + STUDENT_PAGE_SIZE - 1;
    const { data, error } = await supabase
      .from("students")
      .select(STUDENT_ROSTER_SELECT)
      .eq("student_status", "Active")
      .order("student_number", { ascending: true })
      .range(from, to);

    if (error || !data?.length) break;

    students.push(...(data as StudentRow[]));

    if (data.length < STUDENT_PAGE_SIZE) break;
    from += STUDENT_PAGE_SIZE;
  }

  return students;
}

async function fetchActiveStudentsForScope(
  supabase: SupabaseClient,
  session: SessionScope
): Promise<StudentRow[]> {
  const candidateIds = await getCandidateStudentIds(supabase, session);
  if (candidateIds === null) {
    return fetchAllActiveStudents(supabase);
  }
  return fetchActiveStudentsByIds(supabase, candidateIds);
}

type StaffAssignmentRow = {
  department: string | null;
  status: string | null;
  created_at: string;
};

type StaffPersonRow = {
  id: string;
  person_number: string;
  full_name: string;
  staff_assignments:
    | StaffAssignmentRow[]
    | StaffAssignmentRow
    | null;
};

const STAFF_ROSTER_SELECT = `
  id,
  person_number,
  full_name,
  staff_assignments (
    department,
    status,
    created_at
  )
`;

function pickLatestStaffAssignment(
  assignments: StaffPersonRow["staff_assignments"]
): StaffAssignmentRow | undefined {
  const list = Array.isArray(assignments)
    ? assignments
    : assignments
      ? [assignments]
      : [];

  return list.reduce<StaffAssignmentRow | undefined>((latest, row) => {
    if (!latest || row.created_at > latest.created_at) return row;
    return latest;
  }, undefined);
}

/**
 * Active employees for a session department scope. Null department = all
 * active employees (mirrors unscoped student sessions).
 */
async function fetchActiveStaffForScope(
  supabase: SupabaseClient,
  department: string | null
): Promise<StaffPersonRow[]> {
  const staff: StaffPersonRow[] = [];
  let from = 0;

  while (true) {
    let query = supabase
      .from("people")
      .select(
        STAFF_ROSTER_SELECT.replace(
          "staff_assignments (",
          "staff_assignments!inner ("
        )
      )
      .eq("person_kind", "staff")
      .eq("person_status", "Active")
      .eq("staff_assignments.status", "active")
      .order("person_number", { ascending: true })
      .range(from, from + STUDENT_PAGE_SIZE - 1);

    if (department) {
      query = query.eq("staff_assignments.department", department);
    }

    const { data, error } = await query;
    if (error || !data?.length) break;

    staff.push(...(data as unknown as StaffPersonRow[]));

    if (data.length < STUDENT_PAGE_SIZE) break;
    from += STUDENT_PAGE_SIZE;
  }

  return staff;
}

/** Employees referenced by logs, without status/assignment filters. */
async function fetchStaffPeopleByIds(
  supabase: SupabaseClient,
  personIds: string[]
): Promise<StaffPersonRow[]> {
  if (personIds.length === 0) return [];

  const staff: StaffPersonRow[] = [];

  for (const ids of chunkIds(personIds, STUDENT_ID_CHUNK_SIZE)) {
    const { data, error } = await supabase
      .from("people")
      .select(STAFF_ROSTER_SELECT)
      .eq("person_kind", "staff")
      .in("id", ids)
      .order("person_number", { ascending: true });

    if (error || !data) continue;
    staff.push(...(data as unknown as StaffPersonRow[]));
  }

  return staff;
}

async function fetchPagedLogsForSessionIds<T>(
  supabase: SupabaseClient,
  sessionIds: string[],
  select: string
): Promise<T[]> {
  if (!sessionIds.length) return [];

  const logs: T[] = [];

  for (const ids of chunkIds(sessionIds, SESSION_ID_CHUNK_SIZE)) {
    let from = 0;
    while (true) {
      const { data, error } = await supabase
        .from("attendance_logs")
        .select(select)
        .in("session_id", ids)
        .order("id", { ascending: true })
        .range(from, from + LOG_PAGE_SIZE - 1);

      if (error || !data?.length) break;

      logs.push(...(data as T[]));

      if (data.length < LOG_PAGE_SIZE) break;
      from += LOG_PAGE_SIZE;
    }
  }

  return logs;
}

async function fetchLogsForSessionIds(
  supabase: SupabaseClient,
  sessionIds: string[]
): Promise<AttendanceLogCountRow[]> {
  return fetchPagedLogsForSessionIds<AttendanceLogCountRow>(
    supabase,
    sessionIds,
    LOG_COUNT_SELECT
  );
}

async function fetchRosterLogsForSession(
  supabase: SupabaseClient,
  sessionId: string
): Promise<AttendanceLogRow[]> {
  return fetchPagedLogsForSessionIds<AttendanceLogRow>(
    supabase,
    [sessionId],
    LOG_ROSTER_SELECT
  );
}

function tallyScopedCounts(
  students: StudentRow[],
  session: SessionScope,
  logByStudent: Map<string, AttendanceLogCountRow>
): SessionLogCounts {
  const sessionCounts = emptyLogCounts();

  for (const student of students) {
    const academic = pickLatestAcademic(student.student_academic_records);
    if (!studentMatchesSession(academic, session)) continue;

    const log = logByStudent.get(student.id);
    const status =
      log?.device_id === "__voided__"
        ? "Voided"
        : resolveAttendanceStatus(
            log?.scanned_at,
            log?.time_out_at,
            log?.attendance_status
          );

    if (status === "Present") sessionCounts.present++;
    else if (status === "Late") sessionCounts.late++;
    else if (status === "Late (Excused)") sessionCounts.lateExcused++;
    else if (status === "Absent" || status === "Voided") sessionCounts.absent++;
  }

  return sessionCounts;
}

/**
 * Session audience based on session metadata: employee (staff) sessions are
 * those scoped to a staff org unit, or created/checked by an employee-scope
 * checker. Callers additionally treat sessions whose scans are exclusively
 * employees as staff sessions so legacy records stay visible.
 */
async function isStaffAudienceSession(
  supabase: SupabaseClient,
  sessionId: string,
  department?: string | null
): Promise<boolean> {
  if (
    department &&
    STAFF_ORG_UNITS.some(
      (unit) => unit.toLowerCase() === department.trim().toLowerCase()
    )
  ) {
    return true;
  }

  const { data: sessionRow } = await supabase
    .from("attendance_sessions")
    .select("created_by, assigned_checker_id")
    .eq("id", sessionId)
    .maybeSingle();

  const userIds = [
    ...new Set(
      [sessionRow?.created_by, sessionRow?.assigned_checker_id].filter(
        (id): id is string => Boolean(id)
      )
    ),
  ];

  if (userIds.length > 0) {
    const { data: users } = await supabase
      .from("users")
      .select("checker_scope, checker_audience")
      .in("id", userIds);

    for (const user of users ?? []) {
      const scope = (user.checker_scope ?? "") as string;
      const audience = (user.checker_audience ?? "") as string;
      if (
        scope === "employee" ||
        audience === "staff" ||
        audience === "employee" ||
        audience === "both"
      ) {
        return true;
      }
    }
  }

  return false;
}

/** Session IDs in the batch that belong to the employee (staff) audience. */
async function getStaffAudienceSessionIds(
  supabase: SupabaseClient,
  sessions: SessionCountInput[]
): Promise<Set<string>> {
  const result = new Set<string>();
  if (!sessions.length) return result;

  const userIds = new Set<string>();
  const rowsById = new Map<
    string,
    { department: string | null; created_by: string | null; assigned_checker_id: string | null }
  >();

  for (const ids of chunkIds(
    sessions.map((session) => session.id),
    SESSION_ID_CHUNK_SIZE
  )) {
    const { data } = await supabase
      .from("attendance_sessions")
      .select("id, department, created_by, assigned_checker_id")
      .in("id", ids);

    for (const row of data ?? []) {
      rowsById.set(row.id as string, {
        department: ((row.department as string | null) ?? "").trim() || null,
        created_by: (row.created_by as string | null) ?? null,
        assigned_checker_id:
          (row.assigned_checker_id as string | null) ?? null,
      });
      for (const id of [row.created_by, row.assigned_checker_id]) {
        if (typeof id === "string") userIds.add(id);
      }
    }
  }

  const usersWithStaffAudience = new Set<string>();
  for (const ids of chunkIds([...userIds], STUDENT_ID_CHUNK_SIZE)) {
    const { data: users } = await supabase
      .from("users")
      .select("id, checker_scope, checker_audience")
      .in("id", ids);

    for (const user of users ?? []) {
      const scope = (user.checker_scope ?? "") as string;
      const audience = (user.checker_audience ?? "") as string;
      if (
        scope === "employee" ||
        audience === "staff" ||
        audience === "employee" ||
        audience === "both"
      ) {
        usersWithStaffAudience.add(user.id as string);
      }
    }
  }

  for (const [sessionId, row] of rowsById) {
    const staffDepartment =
      row.department &&
      STAFF_ORG_UNITS.some(
        (unit) => unit.toLowerCase() === row.department?.toLowerCase()
      );
    if (
      staffDepartment ||
      (row.created_by && usersWithStaffAudience.has(row.created_by)) ||
      (row.assigned_checker_id &&
        usersWithStaffAudience.has(row.assigned_checker_id))
    ) {
      result.add(sessionId);
    }
  }

  return result;
}

function resolveRosterStatus(log:
  | Pick<AttendanceLogRow, "device_id" | "scanned_at" | "time_out_at" | "attendance_status">
  | undefined
): SessionAttendanceRow["attendance_status"] {
  return log?.device_id === "__voided__"
    ? "Voided"
    : resolveAttendanceStatus(
        log?.scanned_at,
        log?.time_out_at,
        log?.attendance_status
      );
}

/**
 * Employee-only roster for staff sessions: active employees matching the
 * session department scope plus any scanned employee, with Absent
 * placeholders like the student roster.
 */
async function buildStaffRoster(
  supabase: SupabaseClient,
  session: Pick<AttendanceSession, "department" | "course" | "year_level">,
  logs: AttendanceLogRow[]
): Promise<SessionAttendanceRow[]> {
  const logByPerson = new Map<string, AttendanceLogRow>();
  for (const log of logs) {
    if (!log.student_id && log.person_id) {
      logByPerson.set(log.person_id, log);
    }
  }

  const [scopedStaff, loggedStaff] = await Promise.all([
    fetchActiveStaffForScope(supabase, session.department),
    fetchStaffPeopleByIds(supabase, [...logByPerson.keys()]),
  ]);

  const staffById = new Map<string, StaffPersonRow>();
  for (const person of loggedStaff) staffById.set(person.id, person);
  for (const person of scopedStaff) {
    if (!staffById.has(person.id)) staffById.set(person.id, person);
  }

  const checkerIds = [
    ...new Set(
      logs
        .map((log) => log.checker_id)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  const checkerMap = await getCheckerProfileNameMap(supabase, checkerIds);

  const roster: SessionAttendanceRow[] = [];

  for (const person of staffById.values()) {
    const assignment = pickLatestStaffAssignment(person.staff_assignments);
    const log = logByPerson.get(person.id);

    roster.push({
      id: log?.id ?? `absent-${person.id}`,
      student_id: person.id,
      student_number: person.person_number,
      student_name: person.full_name,
      department: assignment?.department ?? session.department,
      year_level: null,
      time_in: log?.scanned_at ?? null,
      time_out: log?.time_out_at ?? null,
      scan_by: log?.checker_id
        ? (checkerMap.get(log.checker_id) ?? null)
        : null,
      attendance_status: resolveRosterStatus(log),
      person_kind: "staff",
    });
  }

  roster.sort((a, b) => a.student_number.localeCompare(b.student_number));
  return roster;
}

export async function getSessionAttendanceRoster(
  sessionId: string
): Promise<SessionAttendanceRow[]> {
  const supabase = await createClient();

  const { data: session, error: sessionError } = await supabase
    .from("attendance_sessions")
    .select("id, department, course, year_level")
    .eq("id", sessionId)
    .maybeSingle();

  if (sessionError || !session) return [];

  const typedLogs = await fetchRosterLogsForSession(supabase, sessionId);

  // Employee sessions show only employees; student sessions only students.
  // Scans answer the question cheaply; metadata classification is only needed
  // for sessions with no scans yet (placeholder base selection).
  const hasStaffLogs = typedLogs.some(
    (log) => !log.student_id && log.person_id
  );
  const hasStudentLogs = typedLogs.some((log) => log.student_id);
  let staffSession = hasStaffLogs && !hasStudentLogs;
  if (!staffSession && !hasStudentLogs && !hasStaffLogs) {
    staffSession = await isStaffAudienceSession(
      supabase,
      sessionId,
      session.department
    );
  }

  if (staffSession) {
    return buildStaffRoster(supabase, session, typedLogs);
  }

  const students = await fetchActiveStudentsForScope(supabase, session);

  const logByStudent = new Map<string, AttendanceLogRow>();
  for (const log of typedLogs) {
    if (log.student_id) logByStudent.set(log.student_id, log);
  }

  // Scans from students outside the session scope (guests from another
  // department/year, or inactive students) still belong to this record set.
  const inScopeIds = new Set(students.map((student) => student.id));
  const scannedOutOfScopeIds = [...logByStudent.keys()].filter(
    (id) => !inScopeIds.has(id)
  );
  if (scannedOutOfScopeIds.length > 0) {
    students.push(
      ...(await fetchStudentsByIdsWithoutStatusFilter(
        supabase,
        scannedOutOfScopeIds
      ))
    );
  }

  const checkerIds = [
    ...new Set(
      typedLogs
        .map((log) => log.checker_id)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  const checkerMap = await getCheckerProfileNameMap(supabase, checkerIds);

  const roster: SessionAttendanceRow[] = [];

  for (const student of students) {
    const academic = pickLatestAcademic(student.student_academic_records);
    const log = logByStudent.get(student.id);
    // In-scope students get Absent placeholders; out-of-scope students only
    // appear when they actually scanned.
    if (!studentMatchesSession(academic, session) && !log) continue;
    const status = resolveRosterStatus(log);

    roster.push({
      id: log?.id ?? `absent-${student.id}`,
      student_id: student.id,
      student_number: student.student_number,
      student_name: student.full_name,
      department: academic?.department ?? session.department,
      year_level: academic?.year_level ?? null,
      time_in: log?.scanned_at ?? null,
      time_out: log?.time_out_at ?? null,
      scan_by: log?.checker_id
        ? (checkerMap.get(log.checker_id) ?? null)
        : null,
      attendance_status: status,
      person_kind: "student",
    });
  }

  roster.sort((a, b) => a.student_number.localeCompare(b.student_number));
  return roster;
}

export async function getSessionAttendanceSummary(sessionId: string) {
  const roster = await getSessionAttendanceRoster(sessionId);
  return summarizeAttendanceStatuses(roster);
}

type SessionCountInput = {
  id: string;
  department: string | null;
  course: string | null;
  year_level: string | null;
};

function sessionScopeKey(session: SessionScope): string {
  return [
    session.department ?? "",
    session.course ?? "",
    session.year_level ?? "",
  ].join("|");
}

type ScopedCountRpcRow = {
  session_id: string;
  present_count: number | string;
  late_count: number | string;
  late_excused_count: number | string;
  absent_count: number | string;
};

function mapRpcCounts(rows: ScopedCountRpcRow[]): SessionLogCountsMap {
  const counts: SessionLogCountsMap = new Map();
  for (const row of rows) {
    counts.set(row.session_id, {
      present: Number(row.present_count ?? 0),
      late: Number(row.late_count ?? 0),
      lateExcused: Number(row.late_excused_count ?? 0),
      absent: Number(row.absent_count ?? 0),
    });
  }
  return counts;
}

function tallyLogsOnly(logs: AttendanceLogCountRow[]): SessionLogCounts {
  const sessionCounts = emptyLogCounts();
  for (const log of logs) {
    if (log.device_id === "__voided__") continue;
    const status = resolveAttendanceStatus(
      log.scanned_at,
      log.time_out_at,
      log.attendance_status
    );
    if (status === "Present") sessionCounts.present++;
    else if (status === "Late") sessionCounts.late++;
    else if (status === "Late (Excused)") sessionCounts.lateExcused++;
  }
  return sessionCounts;
}

/**
 * Batch Present / Late / Late (Excused) / Absent counts for session cards.
 * Employee (staff) sessions are tallied from their employee roster so
 * Present/Absent match the roster view. Student sessions prefer the DB RPC
 * (scoped to latest academic department/course/year_level), fall back to the
 * JS roster tally, then to log-only Present/Late if roster is empty so cards
 * never show 0/0/0 when scans exist.
 */
export async function getScopedSessionCounts(
  sessions: SessionCountInput[]
): Promise<SessionLogCountsMap> {
  const counts: SessionLogCountsMap = new Map();
  if (!sessions.length) return counts;

  const supabase = await createClient();
  const staffSessionIds = await getStaffAudienceSessionIds(supabase, sessions);
  const staffSessions = sessions.filter((session) =>
    staffSessionIds.has(session.id)
  );
  const studentSessions = sessions.filter(
    (session) => !staffSessionIds.has(session.id)
  );

  const staffCountsFilled =
    staffSessions.length > 0
      ? fillStaffSessionCounts(staffSessions, counts)
      : Promise.resolve();
  if (studentSessions.length === 0) {
    await staffCountsFilled;
    return counts;
  }

  const sessionIds = studentSessions.map((session) => session.id);

  const { data: rpcRows, error: rpcError } = await supabase.rpc(
    "get_scoped_session_counts",
    { p_session_ids: sessionIds }
  );

  if (!rpcError && Array.isArray(rpcRows)) {
    const rpcCounts = mapRpcCounts(rpcRows as ScopedCountRpcRow[]);
    for (const session of studentSessions) {
      counts.set(session.id, rpcCounts.get(session.id) ?? emptyLogCounts());
    }

    // If RPC returned zeros for sessions that have scans (scope shapes the
    // SQL does not understand, e.g. comma-separated year levels), recompute
    // the full tally from the JS roster so cards match the detail view.
    const zeroScanSessionIds = studentSessions
      .filter((session) => {
        const c = counts.get(session.id) ?? emptyLogCounts();
        return c.present + c.late + c.lateExcused === 0;
      })
      .map((session) => session.id);

    if (zeroScanSessionIds.length > 0) {
      const repairLogs = await fetchLogsForSessionIds(
        supabase,
        zeroScanSessionIds
      );
      const scannedBySession = new Map<string, boolean>();
      for (const log of repairLogs) {
        if (log.device_id !== "__voided__" && (log.scanned_at || log.time_out_at)) {
          scannedBySession.set(log.session_id, true);
        }
      }
      for (const sessionId of zeroScanSessionIds) {
        if (!scannedBySession.get(sessionId)) continue;
        const roster = await getSessionAttendanceRoster(sessionId);
        if (roster.length > 0) {
          counts.set(sessionId, summarizeAttendanceStatuses(roster));
        } else {
          // Roster empty but scans exist — at least show scan-derived numbers.
          const fromLogs = tallyLogsOnly(
            repairLogs.filter((log) => log.session_id === sessionId)
          );
          counts.set(sessionId, fromLogs);
        }
      }
    }

    await staffCountsFilled;
    return counts;
  }

  // RPC unavailable — previous JS roster path.
  const scopes = uniqueScopes(studentSessions);
  const [allLogs, scopeEntries] = await Promise.all([
    fetchLogsForSessionIds(supabase, sessionIds),
    Promise.all(
      scopes.map(async (scope) => ({
        key: sessionScopeKey(scope),
        students: await fetchActiveStudentsForScope(supabase, scope),
      }))
    ),
  ]);

  const logsBySessionId = new Map<string, AttendanceLogCountRow[]>();
  for (const log of allLogs) {
    const list = logsBySessionId.get(log.session_id) ?? [];
    list.push(log);
    logsBySessionId.set(log.session_id, list);
  }

  const studentsByScope = new Map<string, StudentRow[]>();
  for (const entry of scopeEntries) {
    studentsByScope.set(entry.key, entry.students);
  }

  for (const session of studentSessions) {
    const students = studentsByScope.get(sessionScopeKey(session)) ?? [];
    const sessionLogs = logsBySessionId.get(session.id) ?? [];
    const logByStudent = new Map(
      sessionLogs
        .filter((log): log is AttendanceLogCountRow & { student_id: string } =>
          Boolean(log.student_id)
        )
        .map((log) => [log.student_id, log])
    );
    const scoped = tallyScopedCounts(students, session, logByStudent);
    const scannedScoped = scoped.present + scoped.late + scoped.lateExcused;
    const fromLogs = tallyLogsOnly(sessionLogs);
    const scannedLogs = fromLogs.present + fromLogs.late + fromLogs.lateExcused;

    if (scannedScoped === 0 && scannedLogs > 0) {
      counts.set(session.id, { ...fromLogs, absent: scoped.absent });
    } else {
      counts.set(session.id, scoped);
    }
  }

  await staffCountsFilled;
  return counts;
}

/**
 * Employee sessions count straight from their roster so Present/Late/Absent
 * match what admins see in the attendance view.
 */
async function fillStaffSessionCounts(
  sessions: SessionCountInput[],
  counts: SessionLogCountsMap
): Promise<void> {
  for (const session of sessions) {
    const roster = await getSessionAttendanceRoster(session.id);
    counts.set(session.id, summarizeAttendanceStatuses(roster));
  }
}

function uniqueScopes(sessions: SessionCountInput[]): SessionScope[] {
  const seen = new Set<string>();
  const scopes: SessionScope[] = [];
  for (const session of sessions) {
    const key = sessionScopeKey(session);
    if (seen.has(key)) continue;
    seen.add(key);
    scopes.push({
      department: session.department,
      course: session.course,
      year_level: session.year_level,
    });
  }
  return scopes;
}
