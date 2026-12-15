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
  session_id?: string;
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

export type SessionUserMeta = {
  id: string;
  full_name?: string | null;
  checker_scope: string | null;
  checker_audience: string | null;
};

export type SessionCountInput = {
  id: string;
  department: string | null;
  course: string | null;
  year_level: string | null;
  created_by?: string | null;
  assigned_checker_id?: string | null;
};

type SessionRosterMeta = {
  id: string;
  department: string | null;
  course: string | null;
  year_level: string | null;
  created_by: string | null;
  assigned_checker_id: string | null;
};

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

const STUDENT_PAGE_SIZE = 1000;
/**
 * Keep `.in(id, …)` chunks bounded so PostgREST URLs never exceed proxy limits
 * while running chunks with bounded concurrency to avoid sequential roundtrips.
 */
const STUDENT_ID_CHUNK_SIZE = 100;
const SESSION_ID_CHUNK_SIZE = 50;
const LOG_PAGE_SIZE = 1000;
const ACADEMIC_ID_PAGE_SIZE = 1000;
const QUERY_CONCURRENCY = 6;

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
  "id, session_id, student_id, person_id, checker_id, scanned_at, time_out_at, attendance_status, device_id";

async function mapConcurrent<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => PromiseLike<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current]);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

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

function hasMultiValueScope(session: SessionScope): boolean {
  return (
    Boolean(session.department?.includes(",")) ||
    Boolean(session.course?.includes(",")) ||
    Boolean(session.year_level?.includes(","))
  );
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

function isStaffOrgUnit(department: string | null | undefined): boolean {
  const trimmed = department?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return STAFF_ORG_UNITS.some((unit) => unit.toLowerCase() === lower);
}

/**
 * Only employee-only checkers (`checker_scope === "employee"` or
 * `checker_audience === "staff" | "employee"`) make an empty session a staff
 * session by metadata. Checkers with `checker_audience === "both"` handle both
 * students and employees; their sessions are classified as staff when they have
 * a staff org unit department or employee-only scans.
 */
function isStaffOnlyUser(
  user: Pick<SessionUserMeta, "checker_scope" | "checker_audience"> | undefined
): boolean {
  if (!user) return false;
  const scope = (user.checker_scope ?? "").trim();
  const audience = (user.checker_audience ?? "").trim();
  return (
    scope === "employee" ||
    audience === "staff" ||
    audience === "employee"
  );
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

  const departments = splitScopeValues(session.department);
  const courses = splitScopeValues(session.course);
  const yearLevels = splitScopeValues(session.year_level);

  const buildPageQuery = (from: number, includeCount: boolean) => {
    let query = supabase
      .from("student_academic_records")
      .select("student_id", includeCount ? { count: "exact" } : undefined)
      .order("student_id", { ascending: true })
      .range(from, from + ACADEMIC_ID_PAGE_SIZE - 1);

    if (departments) query = query.in("department", departments);
    if (courses) query = query.in("course", courses);
    if (yearLevels) query = query.in("year_level", yearLevels);
    return query;
  };

  const first = await buildPageQuery(0, true);
  if (first.error || !first.data?.length) return [];

  const studentIds = new Set<string>();
  for (const row of first.data) {
    if (row.student_id) studentIds.add(row.student_id as string);
  }

  const total = first.count ?? first.data.length;
  if (total > ACADEMIC_ID_PAGE_SIZE) {
    const offsets: number[] = [];
    for (let from = ACADEMIC_ID_PAGE_SIZE; from < total; from += ACADEMIC_ID_PAGE_SIZE) {
      offsets.push(from);
    }
    const pages = await mapConcurrent(offsets, QUERY_CONCURRENCY, (from) =>
      buildPageQuery(from, false)
    );
    for (const page of pages) {
      if (page.error || !page.data) continue;
      for (const row of page.data) {
        if (row.student_id) studentIds.add(row.student_id as string);
      }
    }
  }

  return [...studentIds];
}

async function fetchActiveStudentsByIds(
  supabase: SupabaseClient,
  studentIds: string[]
): Promise<StudentRow[]> {
  if (studentIds.length === 0) return [];

  const chunks = chunkIds(studentIds, STUDENT_ID_CHUNK_SIZE);
  const results = await mapConcurrent(chunks, QUERY_CONCURRENCY, async (ids) => {
    const { data, error } = await supabase
      .from("students")
      .select(STUDENT_ROSTER_SELECT)
      .eq("student_status", "Active")
      .in("id", ids)
      .order("student_number", { ascending: true });

    if (error || !data) return [] as StudentRow[];
    return data as StudentRow[];
  });

  return results.flat();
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

  const chunks = chunkIds(studentIds, STUDENT_ID_CHUNK_SIZE);
  const results = await mapConcurrent(chunks, QUERY_CONCURRENCY, async (ids) => {
    const { data, error } = await supabase
      .from("students")
      .select(STUDENT_ROSTER_SELECT)
      .in("id", ids)
      .order("student_number", { ascending: true });

    if (error || !data) return [] as StudentRow[];
    return data as StudentRow[];
  });

  return results.flat();
}

async function fetchAllActiveStudents(
  supabase: SupabaseClient
): Promise<StudentRow[]> {
  const first = await supabase
    .from("students")
    .select(STUDENT_ROSTER_SELECT, { count: "exact" })
    .eq("student_status", "Active")
    .order("student_number", { ascending: true })
    .range(0, STUDENT_PAGE_SIZE - 1);

  if (first.error || !first.data?.length) return [];

  const students: StudentRow[] = [...(first.data as StudentRow[])];
  const total = first.count ?? students.length;

  if (total > STUDENT_PAGE_SIZE) {
    const offsets: number[] = [];
    for (let from = STUDENT_PAGE_SIZE; from < total; from += STUDENT_PAGE_SIZE) {
      offsets.push(from);
    }
    const pages = await mapConcurrent(offsets, QUERY_CONCURRENCY, async (from) => {
      const { data, error } = await supabase
        .from("students")
        .select(STUDENT_ROSTER_SELECT)
        .eq("student_status", "Active")
        .order("student_number", { ascending: true })
        .range(from, from + STUDENT_PAGE_SIZE - 1);

      if (error || !data) return [] as StudentRow[];
      return data as StudentRow[];
    });
    for (const page of pages) {
      students.push(...page);
    }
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

function toStaffAssignmentList(
  assignments: StaffPersonRow["staff_assignments"]
): StaffAssignmentRow[] {
  if (Array.isArray(assignments)) return assignments;
  return assignments ? [assignments] : [];
}

function pickLatestStaffAssignment(
  assignments: StaffPersonRow["staff_assignments"]
): StaffAssignmentRow | undefined {
  return toStaffAssignmentList(assignments).reduce<StaffAssignmentRow | undefined>(
    (latest, row) => {
      if (!latest || row.created_at > latest.created_at) return row;
      return latest;
    },
    undefined
  );
}

function staffMatchesDepartment(
  person: StaffPersonRow,
  department: string | null | undefined
): boolean {
  if (!department?.trim()) return true;
  return toStaffAssignmentList(person.staff_assignments).some(
    (assignment) =>
      assignment.status === "active" &&
      scopeFilterMatches(department, assignment.department)
  );
}

/**
 * Active employees for a session department scope. Null department = all
 * active employees (mirrors unscoped student sessions).
 */
async function fetchActiveStaffForScope(
  supabase: SupabaseClient,
  department: string | null
): Promise<StaffPersonRow[]> {
  const buildPageQuery = (from: number, includeCount: boolean) => {
    let query = supabase
      .from("people")
      .select(
        STAFF_ROSTER_SELECT.replace(
          "staff_assignments (",
          "staff_assignments!inner ("
        ),
        includeCount ? { count: "exact" } : undefined
      )
      .eq("person_kind", "staff")
      .eq("person_status", "Active")
      .eq("staff_assignments.status", "active")
      .order("person_number", { ascending: true })
      .range(from, from + STUDENT_PAGE_SIZE - 1);

    if (department) {
      query = query.eq("staff_assignments.department", department);
    }
    return query;
  };

  const first = await buildPageQuery(0, true);
  if (first.error || !first.data?.length) return [];

  const staff: StaffPersonRow[] = [
    ...(first.data as unknown as StaffPersonRow[]),
  ];
  const total = first.count ?? staff.length;

  if (total > STUDENT_PAGE_SIZE) {
    const offsets: number[] = [];
    for (let from = STUDENT_PAGE_SIZE; from < total; from += STUDENT_PAGE_SIZE) {
      offsets.push(from);
    }
    const pages = await mapConcurrent(offsets, QUERY_CONCURRENCY, (from) =>
      buildPageQuery(from, false)
    );
    for (const page of pages) {
      if (page.error || !page.data) continue;
      staff.push(...(page.data as unknown as StaffPersonRow[]));
    }
  }

  return staff;
}

/** Employees referenced by logs, without status/assignment filters. */
async function fetchStaffPeopleByIds(
  supabase: SupabaseClient,
  personIds: string[]
): Promise<StaffPersonRow[]> {
  if (personIds.length === 0) return [];

  const chunks = chunkIds(personIds, STUDENT_ID_CHUNK_SIZE);
  const results = await mapConcurrent(chunks, QUERY_CONCURRENCY, async (ids) => {
    const { data, error } = await supabase
      .from("people")
      .select(STAFF_ROSTER_SELECT)
      .eq("person_kind", "staff")
      .in("id", ids)
      .order("person_number", { ascending: true });

    if (error || !data) return [] as StaffPersonRow[];
    return data as unknown as StaffPersonRow[];
  });

  return results.flat();
}

async function fetchPagedLogsForSessionIds<T>(
  supabase: SupabaseClient,
  sessionIds: string[],
  select: string
): Promise<T[]> {
  if (!sessionIds.length) return [];

  const chunks = chunkIds(sessionIds, SESSION_ID_CHUNK_SIZE);
  const chunkResults = await mapConcurrent(
    chunks,
    QUERY_CONCURRENCY,
    async (ids) => {
      const first = await supabase
        .from("attendance_logs")
        .select(select, { count: "exact" })
        .in("session_id", ids)
        .order("id", { ascending: true })
        .range(0, LOG_PAGE_SIZE - 1);

      if (first.error || !first.data?.length) return [] as T[];

      const chunkLogs: T[] = [...(first.data as T[])];
      const total = first.count ?? chunkLogs.length;

      if (total > LOG_PAGE_SIZE) {
        const offsets: number[] = [];
        for (let from = LOG_PAGE_SIZE; from < total; from += LOG_PAGE_SIZE) {
          offsets.push(from);
        }
        const pages = await mapConcurrent(offsets, QUERY_CONCURRENCY, async (from) => {
          const { data, error } = await supabase
            .from("attendance_logs")
            .select(select)
            .in("session_id", ids)
            .order("id", { ascending: true })
            .range(from, from + LOG_PAGE_SIZE - 1);

          if (error || !data) return [] as T[];
          return data as T[];
        });
        for (const page of pages) {
          chunkLogs.push(...page);
        }
      }

      return chunkLogs;
    }
  );

  return chunkResults.flat();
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

async function fetchRosterLogsForSessions(
  supabase: SupabaseClient,
  sessionIds: string[]
): Promise<AttendanceLogRow[]> {
  return fetchPagedLogsForSessionIds<AttendanceLogRow>(
    supabase,
    sessionIds,
    LOG_ROSTER_SELECT
  );
}

function addResolvedStatusToCounts(
  counts: SessionLogCounts,
  status: SessionAttendanceRow["attendance_status"]
): void {
  if (status === "Present") counts.present++;
  else if (status === "Late") counts.late++;
  else if (status === "Late (Excused)") counts.lateExcused++;
  else if (status === "Absent" || status === "Voided") counts.absent++;
}

function tallyScopedStudentCounts(
  students: StudentRow[],
  session: SessionScope,
  logByStudent: Map<string, AttendanceLogCountRow>
): SessionLogCounts {
  const sessionCounts = emptyLogCounts();
  const seenStudentIds = new Set<string>();

  for (const student of students) {
    const academic = pickLatestAcademic(student.student_academic_records);
    if (!studentMatchesSession(academic, session)) continue;

    seenStudentIds.add(student.id);
    const log = logByStudent.get(student.id);
    addResolvedStatusToCounts(sessionCounts, resolveRosterStatus(log));
  }

  // Include scans from guests/inactive students outside the session scope so
  // counts match the session detail roster.
  for (const [studentId, log] of logByStudent) {
    if (seenStudentIds.has(studentId)) continue;
    addResolvedStatusToCounts(sessionCounts, resolveRosterStatus(log));
  }

  return sessionCounts;
}

function tallyStaffSessionCountsFromData(
  allActiveStaff: StaffPersonRow[],
  department: string | null,
  sessionLogs: AttendanceLogCountRow[]
): SessionLogCounts {
  const logByPerson = new Map<string, AttendanceLogCountRow>();
  for (const log of sessionLogs) {
    if (!log.student_id && log.person_id) {
      logByPerson.set(log.person_id, log);
    }
  }

  const sessionCounts = emptyLogCounts();
  const seenPersonIds = new Set<string>();

  for (const person of allActiveStaff) {
    if (!staffMatchesDepartment(person, department)) continue;
    seenPersonIds.add(person.id);
    addResolvedStatusToCounts(
      sessionCounts,
      resolveRosterStatus(logByPerson.get(person.id))
    );
  }

  for (const [personId, log] of logByPerson) {
    if (seenPersonIds.has(personId)) continue;
    addResolvedStatusToCounts(sessionCounts, resolveRosterStatus(log));
  }

  return sessionCounts;
}

async function fetchUsersMetaByIds(
  supabase: SupabaseClient,
  userIds: string[],
  existing?: Map<string, SessionUserMeta>
): Promise<Map<string, SessionUserMeta>> {
  const result = new Map<string, SessionUserMeta>(existing ?? []);
  const missing = userIds.filter((id) => !result.has(id));
  if (missing.length === 0) return result;

  const chunks = chunkIds(missing, STUDENT_ID_CHUNK_SIZE);
  const rows = await mapConcurrent(chunks, QUERY_CONCURRENCY, async (ids) => {
    const { data } = await supabase
      .from("users")
      .select("id, full_name, checker_scope, checker_audience")
      .in("id", ids);
    return (data ?? []) as SessionUserMeta[];
  });

  for (const user of rows.flat()) {
    result.set(user.id, user);
  }

  return result;
}

/**
 * Session audience based on session metadata: employee (staff) sessions are
 * those scoped to a staff org unit, or created/checked by an employee-only
 * checker. Callers additionally treat sessions whose scans are exclusively
 * employees as staff sessions so legacy and "both"-checker records stay accurate.
 */
async function isStaffAudienceSession(
  supabase: SupabaseClient,
  session: {
    id: string;
    department?: string | null;
    created_by?: string | null;
    assigned_checker_id?: string | null;
  }
): Promise<boolean> {
  if (isStaffOrgUnit(session.department)) {
    return true;
  }

  let createdBy = session.created_by;
  let assignedCheckerId = session.assigned_checker_id;

  if (createdBy === undefined && assignedCheckerId === undefined) {
    const { data: sessionRow } = await supabase
      .from("attendance_sessions")
      .select("created_by, assigned_checker_id")
      .eq("id", session.id)
      .maybeSingle();
    createdBy = sessionRow?.created_by ?? null;
    assignedCheckerId = sessionRow?.assigned_checker_id ?? null;
  }

  const userIds = [
    ...new Set(
      [createdBy, assignedCheckerId].filter((id): id is string => Boolean(id))
    ),
  ];

  if (userIds.length > 0) {
    const usersMap = await fetchUsersMetaByIds(supabase, userIds);
    for (const id of userIds) {
      if (isStaffOnlyUser(usersMap.get(id))) return true;
    }
  }

  return false;
}

/** Session IDs in the batch that belong to the employee (staff) audience by metadata. */
async function getStaffAudienceSessionIds(
  supabase: SupabaseClient,
  sessions: SessionCountInput[],
  preloadedUsers?: Map<string, SessionUserMeta>
): Promise<Set<string>> {
  const result = new Set<string>();
  if (!sessions.length) return result;

  const userIds = new Set<string>();
  const rowsById = new Map<
    string,
    {
      department: string | null;
      created_by: string | null;
      assigned_checker_id: string | null;
    }
  >();

  const needSessionMetaIds: string[] = [];
  for (const session of sessions) {
    if (isStaffOrgUnit(session.department)) {
      result.add(session.id);
      continue;
    }
    if (
      session.created_by !== undefined ||
      session.assigned_checker_id !== undefined
    ) {
      const createdBy = session.created_by ?? null;
      const assignedCheckerId = session.assigned_checker_id ?? null;
      rowsById.set(session.id, {
        department: session.department?.trim() || null,
        created_by: createdBy,
        assigned_checker_id: assignedCheckerId,
      });
      if (createdBy) userIds.add(createdBy);
      if (assignedCheckerId) userIds.add(assignedCheckerId);
    } else {
      needSessionMetaIds.push(session.id);
    }
  }

  if (needSessionMetaIds.length > 0) {
    const chunks = chunkIds(needSessionMetaIds, SESSION_ID_CHUNK_SIZE);
    const metaResults = await mapConcurrent(
      chunks,
      QUERY_CONCURRENCY,
      async (ids) => {
        const { data } = await supabase
          .from("attendance_sessions")
          .select("id, department, created_by, assigned_checker_id")
          .in("id", ids);
        return data ?? [];
      }
    );

    for (const row of metaResults.flat()) {
      const dept = ((row.department as string | null) ?? "").trim() || null;
      const createdBy = (row.created_by as string | null) ?? null;
      const assignedCheckerId =
        (row.assigned_checker_id as string | null) ?? null;
      rowsById.set(row.id as string, {
        department: dept,
        created_by: createdBy,
        assigned_checker_id: assignedCheckerId,
      });
      if (createdBy) userIds.add(createdBy);
      if (assignedCheckerId) userIds.add(assignedCheckerId);
    }
  }

  const usersMap = await fetchUsersMetaByIds(
    supabase,
    [...userIds],
    preloadedUsers
  );

  for (const [sessionId, row] of rowsById) {
    if (
      isStaffOrgUnit(row.department) ||
      (row.created_by && isStaffOnlyUser(usersMap.get(row.created_by))) ||
      (row.assigned_checker_id &&
        isStaffOnlyUser(usersMap.get(row.assigned_checker_id)))
    ) {
      result.add(sessionId);
    }
  }

  return result;
}

function resolveRosterStatus(
  log:
    | Pick<
        AttendanceLogRow,
        "device_id" | "scanned_at" | "time_out_at" | "attendance_status"
      >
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

function buildStaffRosterFromData(
  session: Pick<AttendanceSession, "department" | "course" | "year_level">,
  logs: AttendanceLogRow[],
  scopedStaff: StaffPersonRow[],
  loggedStaffById: Map<string, StaffPersonRow>,
  checkerMap: Map<string, string>
): SessionAttendanceRow[] {
  const logByPerson = new Map<string, AttendanceLogRow>();
  for (const log of logs) {
    if (!log.student_id && log.person_id) {
      logByPerson.set(log.person_id, log);
    }
  }

  const staffById = new Map<string, StaffPersonRow>();
  for (const personId of logByPerson.keys()) {
    const person = loggedStaffById.get(personId);
    if (person) staffById.set(person.id, person);
  }
  for (const person of scopedStaff) {
    if (!staffById.has(person.id)) staffById.set(person.id, person);
  }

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

function buildStudentRosterFromData(
  session: SessionScope,
  logs: AttendanceLogRow[],
  activeStudents: StudentRow[],
  extraStudentsById: Map<string, StudentRow>,
  checkerMap: Map<string, string>
): SessionAttendanceRow[] {
  const logByStudent = new Map<string, AttendanceLogRow>();
  for (const log of logs) {
    if (log.student_id) logByStudent.set(log.student_id, log);
  }

  const roster: SessionAttendanceRow[] = [];
  const seenIds = new Set<string>();

  for (const student of activeStudents) {
    const academic = pickLatestAcademic(student.student_academic_records);
    const log = logByStudent.get(student.id);
    if (!studentMatchesSession(academic, session) && !log) continue;
    seenIds.add(student.id);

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
      attendance_status: resolveRosterStatus(log),
      person_kind: "student",
    });
  }

  for (const [studentId, log] of logByStudent) {
    if (seenIds.has(studentId)) continue;
    const student = extraStudentsById.get(studentId);
    if (!student) continue;
    const academic = pickLatestAcademic(student.student_academic_records);

    roster.push({
      id: log.id,
      student_id: student.id,
      student_number: student.student_number,
      student_name: student.full_name,
      department: academic?.department ?? session.department,
      year_level: academic?.year_level ?? null,
      time_in: log.scanned_at ?? null,
      time_out: log.time_out_at ?? null,
      scan_by: log.checker_id
        ? (checkerMap.get(log.checker_id) ?? null)
        : null,
      attendance_status: resolveRosterStatus(log),
      person_kind: "student",
    });
  }

  roster.sort((a, b) => a.student_number.localeCompare(b.student_number));
  return roster;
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
  const loggedPersonIds = [
    ...new Set(
      logs
        .filter((log) => !log.student_id && log.person_id)
        .map((log) => log.person_id as string)
    ),
  ];
  const checkerIds = [
    ...new Set(
      logs
        .map((log) => log.checker_id)
        .filter((id): id is string => Boolean(id))
    ),
  ];

  const [scopedStaff, loggedStaff, checkerMap] = await Promise.all([
    fetchActiveStaffForScope(supabase, session.department),
    fetchStaffPeopleByIds(supabase, loggedPersonIds),
    getCheckerProfileNameMap(supabase, checkerIds),
  ]);

  const loggedStaffById = new Map(loggedStaff.map((person) => [person.id, person]));
  return buildStaffRosterFromData(
    session,
    logs,
    scopedStaff,
    loggedStaffById,
    checkerMap
  );
}

export async function getSessionAttendanceRoster(
  sessionId: string
): Promise<SessionAttendanceRow[]> {
  const supabase = await createClient();

  const [sessionResult, typedLogs] = await Promise.all([
    supabase
      .from("attendance_sessions")
      .select("id, department, course, year_level, created_by, assigned_checker_id")
      .eq("id", sessionId)
      .maybeSingle(),
    fetchRosterLogsForSessions(supabase, [sessionId]),
  ]);

  const { data: session, error: sessionError } = sessionResult;
  if (sessionError || !session) return [];

  // Employee sessions show only employees; student sessions only students.
  // Scans answer the question cheaply; metadata classification is only needed
  // for sessions with no scans yet (placeholder base selection).
  const hasStaffLogs = typedLogs.some(
    (log) => !log.student_id && log.person_id
  );
  const hasStudentLogs = typedLogs.some((log) => log.student_id);
  let staffSession = hasStaffLogs && !hasStudentLogs;
  if (!staffSession && !hasStudentLogs && !hasStaffLogs) {
    staffSession = await isStaffAudienceSession(supabase, session);
  }

  if (staffSession) {
    return buildStaffRoster(supabase, session, typedLogs);
  }

  const checkerIds = [
    ...new Set(
      typedLogs
        .map((log) => log.checker_id)
        .filter((id): id is string => Boolean(id))
    ),
  ];

  const [students, checkerMap] = await Promise.all([
    fetchActiveStudentsForScope(supabase, session),
    getCheckerProfileNameMap(supabase, checkerIds),
  ]);

  const inScopeIds = new Set(students.map((student) => student.id));
  const scannedOutOfScopeIds = [
    ...new Set(
      typedLogs
        .map((log) => log.student_id)
        .filter((id): id is string => typeof id === "string" && id.length > 0 && !inScopeIds.has(id))
    ),
  ];

  const extraStudents =
    scannedOutOfScopeIds.length > 0
      ? await fetchStudentsByIdsWithoutStatusFilter(supabase, scannedOutOfScopeIds)
      : [];
  const extraStudentsById = new Map(extraStudents.map((s) => [s.id, s]));

  return buildStudentRosterFromData(
    session,
    typedLogs,
    students,
    extraStudentsById,
    checkerMap
  );
}

/**
 * Load full attendance rosters for multiple sessions in one batched pass.
 * Reuses a single active-student / active-staff / checker-profile fetch across
 * all sessions instead of re-querying per session (used by Reports & Exports).
 */
export async function getSessionAttendanceRostersBatch(
  sessionIds: string[]
): Promise<Map<string, SessionAttendanceRow[]>> {
  const rosters = new Map<string, SessionAttendanceRow[]>();
  const uniqueIds = [...new Set(sessionIds.filter(Boolean))];
  if (uniqueIds.length === 0) return rosters;

  if (uniqueIds.length === 1) {
    rosters.set(uniqueIds[0], await getSessionAttendanceRoster(uniqueIds[0]));
    return rosters;
  }

  const supabase = await createClient();

  const [sessionMetaChunks, allLogs] = await Promise.all([
    mapConcurrent(
      chunkIds(uniqueIds, SESSION_ID_CHUNK_SIZE),
      QUERY_CONCURRENCY,
      async (ids) => {
        const { data } = await supabase
          .from("attendance_sessions")
          .select("id, department, course, year_level, created_by, assigned_checker_id")
          .in("id", ids);
        return (data ?? []) as SessionRosterMeta[];
      }
    ),
    fetchRosterLogsForSessions(supabase, uniqueIds),
  ]);

  const sessions = sessionMetaChunks.flat();
  if (sessions.length === 0) return rosters;

  const logsBySession = new Map<string, AttendanceLogRow[]>();
  const checkerIds = new Set<string>();
  for (const log of allLogs) {
    const sid = log.session_id;
    if (!sid) continue;
    const list = logsBySession.get(sid) ?? [];
    list.push(log);
    logsBySession.set(sid, list);
    if (log.checker_id) checkerIds.add(log.checker_id);
  }

  const emptySessions: SessionRosterMeta[] = [];
  const staffSessionIds = new Set<string>();
  const studentSessions: SessionRosterMeta[] = [];
  const staffSessions: SessionRosterMeta[] = [];

  for (const session of sessions) {
    const logs = logsBySession.get(session.id) ?? [];
    const hasStaffLogs = logs.some((log) => !log.student_id && log.person_id);
    const hasStudentLogs = logs.some((log) => log.student_id);
    if (hasStaffLogs && !hasStudentLogs) {
      staffSessionIds.add(session.id);
    } else if (!hasStaffLogs && !hasStudentLogs) {
      emptySessions.push(session);
    }
  }

  const [metadataStaffIds, checkerMap] = await Promise.all([
    emptySessions.length > 0
      ? getStaffAudienceSessionIds(supabase, emptySessions)
      : Promise.resolve(new Set<string>()),
    getCheckerProfileNameMap(supabase, [...checkerIds]),
  ]);

  for (const id of metadataStaffIds) staffSessionIds.add(id);

  for (const session of sessions) {
    if (staffSessionIds.has(session.id)) staffSessions.push(session);
    else studentSessions.push(session);
  }

  const staffLoggedPersonIds = [
    ...new Set(
      staffSessions.flatMap((s) =>
        (logsBySession.get(s.id) ?? [])
          .filter((log) => !log.student_id && log.person_id)
          .map((log) => log.person_id as string)
      )
    ),
  ];

  // Fetch student pool once across all student sessions, and staff pool once
  // across all staff sessions.
  const studentScopes = uniqueScopes(studentSessions);
  const fetchStudentPool = async (): Promise<StudentRow[]> => {
    if (studentSessions.length === 0) return [];
    if (studentScopes.length === 1 && hasScopeFilter(studentScopes[0])) {
      return fetchActiveStudentsForScope(supabase, studentScopes[0]);
    }
    return fetchAllActiveStudents(supabase);
  };

  const [allActiveStudents, allActiveStaff, loggedStaff] = await Promise.all([
    fetchStudentPool(),
    staffSessions.length > 0
      ? fetchActiveStaffForScope(supabase, null)
      : Promise.resolve([] as StaffPersonRow[]),
    staffLoggedPersonIds.length > 0
      ? fetchStaffPeopleByIds(supabase, staffLoggedPersonIds)
      : Promise.resolve([] as StaffPersonRow[]),
  ]);

  const activeStudentIdSet = new Set(allActiveStudents.map((s) => s.id));
  const outOfScopeStudentIds = [
    ...new Set(
      studentSessions.flatMap((s) =>
        (logsBySession.get(s.id) ?? [])
          .map((log) => log.student_id)
          .filter((id): id is string => typeof id === "string" && id.length > 0 && !activeStudentIdSet.has(id))
      )
    ),
  ];

  const extraStudents =
    outOfScopeStudentIds.length > 0
      ? await fetchStudentsByIdsWithoutStatusFilter(supabase, outOfScopeStudentIds)
      : [];
  const extraStudentsById = new Map(extraStudents.map((s) => [s.id, s]));
  const loggedStaffById = new Map(loggedStaff.map((p) => [p.id, p]));

  for (const session of staffSessions) {
    const logs = logsBySession.get(session.id) ?? [];
    const scopedStaff = allActiveStaff.filter((person) =>
      staffMatchesDepartment(person, session.department)
    );
    rosters.set(
      session.id,
      buildStaffRosterFromData(
        session,
        logs,
        scopedStaff,
        loggedStaffById,
        checkerMap
      )
    );
  }

  for (const session of studentSessions) {
    const logs = logsBySession.get(session.id) ?? [];
    rosters.set(
      session.id,
      buildStudentRosterFromData(
        session,
        logs,
        allActiveStudents,
        extraStudentsById,
        checkerMap
      )
    );
  }

  return rosters;
}

export async function getSessionAttendanceSummary(sessionId: string) {
  const roster = await getSessionAttendanceRoster(sessionId);
  return summarizeAttendanceStatuses(roster);
}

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
 * Fetch student counts for a batch of sessions in JS (used for comma-separated
 * multi-target scopes, RPC repair, or RPC fallback) with a single shared
 * student fetch instead of per-session roster loads.
 */
async function fillStudentSessionCountsInJs(
  supabase: SupabaseClient,
  sessions: SessionCountInput[],
  counts: SessionLogCountsMap,
  preloadedLogsBySession?: Map<string, AttendanceLogCountRow[]>
): Promise<void> {
  if (!sessions.length) return;

  const sessionIds = sessions.map((s) => s.id);
  const missingLogSessionIds = preloadedLogsBySession
    ? sessionIds.filter((id) => !preloadedLogsBySession.has(id))
    : sessionIds;

  const scopes = uniqueScopes(sessions);
  const useFullStudentFetch =
    scopes.some((scope) => !hasScopeFilter(scope)) || scopes.length > 1;

  const [fetchedLogs, studentData] = await Promise.all([
    missingLogSessionIds.length > 0
      ? fetchLogsForSessionIds(supabase, missingLogSessionIds)
      : Promise.resolve([] as AttendanceLogCountRow[]),
    useFullStudentFetch
      ? fetchAllActiveStudents(supabase).then((all) => ({
          kind: "all" as const,
          all,
        }))
      : fetchActiveStudentsForScope(supabase, scopes[0]).then((scoped) => ({
          kind: "single" as const,
          scoped,
        })),
  ]);

  const logsBySessionId = new Map<string, AttendanceLogCountRow[]>();
  if (preloadedLogsBySession) {
    for (const [sid, list] of preloadedLogsBySession) {
      logsBySessionId.set(sid, list);
    }
  }
  for (const log of fetchedLogs) {
    const list = logsBySessionId.get(log.session_id) ?? [];
    list.push(log);
    logsBySessionId.set(log.session_id, list);
  }

  const studentPool =
    studentData.kind === "all" ? studentData.all : studentData.scoped;

  for (const session of sessions) {
    const sessionLogs = logsBySessionId.get(session.id) ?? [];
    const logByStudent = new Map<string, AttendanceLogCountRow>();
    for (const log of sessionLogs) {
      if (log.student_id) logByStudent.set(log.student_id, log);
    }

    const scoped = tallyScopedStudentCounts(studentPool, session, logByStudent);
    const scannedScoped = scoped.present + scoped.late + scoped.lateExcused;
    const fromLogs = tallyLogsOnly(sessionLogs);
    const scannedLogs = fromLogs.present + fromLogs.late + fromLogs.lateExcused;

    if (scannedScoped === 0 && scannedLogs > 0) {
      counts.set(session.id, { ...fromLogs, absent: scoped.absent });
    } else {
      counts.set(session.id, scoped);
    }
  }
}

/**
 * Batch staff counts in 2 parallel queries (active staff + batched logs)
 * instead of running getSessionAttendanceRoster sequentially per session.
 */
async function fillStaffSessionCounts(
  supabase: SupabaseClient,
  sessions: SessionCountInput[],
  counts: SessionLogCountsMap,
  preloadedLogsBySession?: Map<string, AttendanceLogCountRow[]>,
  preloadedStaff?: StaffPersonRow[]
): Promise<void> {
  if (!sessions.length) return;

  const missingLogIds = preloadedLogsBySession
    ? sessions.map((s) => s.id).filter((id) => !preloadedLogsBySession.has(id))
    : sessions.map((s) => s.id);

  const [allActiveStaff, fetchedLogs] = await Promise.all([
    preloadedStaff
      ? Promise.resolve(preloadedStaff)
      : fetchActiveStaffForScope(supabase, null),
    missingLogIds.length > 0
      ? fetchLogsForSessionIds(supabase, missingLogIds)
      : Promise.resolve([] as AttendanceLogCountRow[]),
  ]);

  const logsBySession = new Map<string, AttendanceLogCountRow[]>();
  if (preloadedLogsBySession) {
    for (const [sid, list] of preloadedLogsBySession) {
      logsBySession.set(sid, list);
    }
  }
  for (const log of fetchedLogs) {
    const list = logsBySession.get(log.session_id) ?? [];
    list.push(log);
    logsBySession.set(log.session_id, list);
  }

  for (const session of sessions) {
    const sessionLogs = logsBySession.get(session.id) ?? [];
    counts.set(
      session.id,
      tallyStaffSessionCountsFromData(
        allActiveStaff,
        session.department,
        sessionLogs
      )
    );
  }
}

/**
 * Batch Present / Late / Late (Excused) / Absent counts for session cards.
 * - Metadata staff sessions (staff org unit or employee-only checker) are
 *   tallied in one batched staff query.
 * - Comma-separated student scopes (which the SQL equality RPC cannot match)
 *   are tallied in parallel in one batched JS pass.
 * - All remaining student sessions use the DB RPC `get_scoped_session_counts`.
 * - Any remaining RPC session returning 0 scans is checked once in batch for
 *   employee-only scans (e.g. a "both" checker scanning employees) or
 *   unmatched student logs.
 */
export async function getScopedSessionCounts(
  sessions: SessionCountInput[],
  options?: { usersById?: Map<string, SessionUserMeta> }
): Promise<SessionLogCountsMap> {
  const counts: SessionLogCountsMap = new Map();
  if (!sessions.length) return counts;

  const supabase = await createClient();
  const staffSessionIds = await getStaffAudienceSessionIds(
    supabase,
    sessions,
    options?.usersById
  );

  const staffSessions: SessionCountInput[] = [];
  const multiScopeStudentSessions: SessionCountInput[] = [];
  const rpcStudentSessions: SessionCountInput[] = [];

  for (const session of sessions) {
    if (staffSessionIds.has(session.id)) {
      staffSessions.push(session);
    } else if (hasMultiValueScope(session)) {
      multiScopeStudentSessions.push(session);
    } else {
      rpcStudentSessions.push(session);
    }
  }

  const rpcSessionIds = rpcStudentSessions.map((session) => session.id);

  // Run staff counts, multi-scope student counts, and RPC student counts in parallel!
  const [, , rpcResult] = await Promise.all([
    fillStaffSessionCounts(supabase, staffSessions, counts),
    fillStudentSessionCountsInJs(supabase, multiScopeStudentSessions, counts),
    rpcSessionIds.length > 0
      ? supabase.rpc("get_scoped_session_counts", {
          p_session_ids: rpcSessionIds,
        })
      : Promise.resolve({ data: [] as ScopedCountRpcRow[], error: null }),
  ]);

  if (rpcSessionIds.length === 0) {
    return counts;
  }

  if (!rpcResult.error && Array.isArray(rpcResult.data)) {
    const rpcCounts = mapRpcCounts(rpcResult.data as ScopedCountRpcRow[]);
    for (const session of rpcStudentSessions) {
      counts.set(session.id, rpcCounts.get(session.id) ?? emptyLogCounts());
    }

    // Check only sessions where RPC reported 0 scans in case a "both"-audience
    // checker ran an employee-only session or a scope mismatch occurred.
    const zeroScanSessions = rpcStudentSessions.filter((session) => {
      const c = counts.get(session.id) ?? emptyLogCounts();
      return c.present + c.late + c.lateExcused === 0;
    });

    if (zeroScanSessions.length > 0) {
      const repairLogs = await fetchLogsForSessionIds(
        supabase,
        zeroScanSessions.map((s) => s.id)
      );
      const logsBySession = new Map<string, AttendanceLogCountRow[]>();
      for (const log of repairLogs) {
        const list = logsBySession.get(log.session_id) ?? [];
        list.push(log);
        logsBySession.set(log.session_id, list);
      }

      const staffRepairSessions: SessionCountInput[] = [];
      const studentRepairSessions: SessionCountInput[] = [];

      for (const session of zeroScanSessions) {
        const sessionLogs = logsBySession.get(session.id) ?? [];
        const hasValidScan = sessionLogs.some(
          (log) => log.device_id !== "__voided__" && (log.scanned_at || log.time_out_at)
        );
        if (!hasValidScan) continue;

        const hasStaffLogs = sessionLogs.some(
          (log) => !log.student_id && log.person_id
        );
        const hasStudentLogs = sessionLogs.some((log) => log.student_id);

        if (hasStaffLogs && !hasStudentLogs) {
          staffRepairSessions.push(session);
        } else {
          studentRepairSessions.push(session);
        }
      }

      await Promise.all([
        fillStaffSessionCounts(supabase, staffRepairSessions, counts, logsBySession),
        fillStudentSessionCountsInJs(
          supabase,
          studentRepairSessions,
          counts,
          logsBySession
        ),
      ]);
    }

    return counts;
  }

  // RPC unavailable — batched JS fallback.
  await fillStudentSessionCountsInJs(supabase, rpcStudentSessions, counts);
  return counts;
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
