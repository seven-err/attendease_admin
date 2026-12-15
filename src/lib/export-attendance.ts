import {
  AttendanceReportRow,
  PenaltySessionContext,
  SessionAttendanceRow,
} from "@/lib/attendeaseTypes";
import { hasNoTimeIn, hasNoTimeOut } from "@/lib/attendance";
import { YEAR_LEVELS } from "@/lib/constants";
import { formatDateTime } from "@/lib/format";
import {
  assessRecordPenalty,
  exportPenaltyCell,
  sumFinalizedPenalties,
} from "@/lib/penalties";

/** Format stored UTC timestamps as Philippine wall-clock for exports. */
function exportPhDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  return formatDateTime(iso);
}

/** Time In CSV cell: "No Time In" when timed out without time in. */
export function exportTimeInCell(
  timeIn: string | null | undefined,
  timeOut: string | null | undefined
): string {
  if (timeIn) return exportPhDateTime(timeIn);
  if (timeOut) return "No Time In";
  return "";
}

/** Time Out CSV cell: "No Time Out" when timed in without time out. */
export function exportTimeOutCell(
  timeIn: string | null | undefined,
  timeOut: string | null | undefined
): string {
  if (timeOut) return exportPhDateTime(timeOut);
  if (timeIn) return "No Time Out";
  return "";
}

export function slugifyFilename(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/** Keep names readable while removing characters unsafe in file names. */
function sanitizeFilenamePart(value: string): string {
  return value
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export type AttendanceExportMode = "detailed" | "summary";

export type AttendanceExportFilenameInput = {
  mainSessionName?: string | null;
  sessionTitle: string;
  date: string;
  department?: string | null;
  /** Selected attendance status filter; "all" or omitted → status(All). */
  statusFilter?: string | null;
  /** detailed | summary — included in filename when provided. */
  exportMode?: AttendanceExportMode | null;
};

/**
 * Example: ASEAN & NOVELTY Practice(9th Day Practice)-2026-08-13-status(Present).xlsx
 * Summary: ASEAN Practice-2026-08-13-dept(CCS)-summary-status(All).xlsx
 */
export function buildAttendanceExportFilename(
  input: AttendanceExportFilenameInput
): string {
  const sessionName =
    sanitizeFilenamePart(input.sessionTitle) || "session";
  const datePart = sanitizeFilenamePart(input.date) || "undated";
  const picked =
    input.statusFilter && input.statusFilter !== "all"
      ? sanitizeFilenamePart(input.statusFilter)
      : "All";
  const statusPart = `status(${picked})`;
  const modePart =
    input.exportMode === "summary"
      ? "summary"
      : input.exportMode === "detailed"
        ? "detailed"
        : "";

  const deptPart =
    input.department === "by_department"
      ? "by-dept"
      : input.department && input.department !== "all"
        ? `dept(${sanitizeFilenamePart(input.department)})`
        : "";

  const mainName = input.mainSessionName
    ? sanitizeFilenamePart(input.mainSessionName)
    : "";

  const base = mainName
    ? `${mainName}(${sessionName})-${datePart}`
    : `${sessionName}-${datePart}`;

  const parts = [base];
  if (deptPart) parts.push(deptPart);
  if (modePart) parts.push(modePart);
  parts.push(statusPart);

  return `${parts.join("-")}.xlsx`;
}

export function downloadXlsx(filename: string, base64: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/** Keep legacy CSV downloads for import templates and QR token exports. */
export function downloadCsv(filename: string, csv: string): void {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

const REPORT_HEADERS = [
  "Student #",
  "Name",
  "Department",
  "Year Level",
  "Date",
  "Session",
  "Time In (PHT)",
  "Time Out (PHT)",
  "Scan By",
  "Status",
  "Penalty (PHP)",
] as const;

const PENALTY_TOTAL_LABEL = "Total Penalties (PHP)";

/** Rank year levels 1st→5th; blank/unknown values sort last. */
function yearLevelRank(yearLevel: string | null | undefined): number {
  if (!yearLevel) return YEAR_LEVELS.length;
  const index = (YEAR_LEVELS as readonly string[]).indexOf(yearLevel.trim());
  return index === -1 ? YEAR_LEVELS.length : index;
}

/** Exports are grouped by year level (1st→4th), then by student number. */
function compareByYearLevel(
  a: { year_level: string | null; student_number: string },
  b: { year_level: string | null; student_number: string }
): number {
  const byYear = yearLevelRank(a.year_level) - yearLevelRank(b.year_level);
  if (byYear !== 0) return byYear;
  return a.student_number.localeCompare(b.student_number);
}

/** Detailed sheet: header + one row per record + penalty total row. */
export function buildDetailedSheetRows(
  records: AttendanceReportRow[]
): (string | number)[][] {
  const rows: (string | number)[][] = [[...REPORT_HEADERS]];
  const ordered = [...records].sort(compareByYearLevel);

  for (const record of ordered) {
    const penalty = assessRecordPenalty(record);
    rows.push([
      record.student_number,
      record.student_name,
      record.department ?? "",
      record.year_level ?? "",
      record.date,
      record.session_title,
      exportTimeInCell(record.time_in, record.time_out),
      exportTimeOutCell(record.time_in, record.time_out),
      record.scan_by ?? "",
      record.attendance_status,
      exportPenaltyCell(penalty),
    ]);
  }

  const total = sumFinalizedPenalties(
    records.map((record) => assessRecordPenalty(record))
  );
  if (records.length > 0) {
    rows.push([
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      PENALTY_TOTAL_LABEL,
      total.toFixed(2),
    ]);
  }

  return rows;
}

export type AttendanceSummaryExportRow = {
  student_number: string;
  student_name: string;
  department: string | null;
  year_level: string | null;
  present: number;
  late: number;
  lateExcused: number;
  noTimeOut: number;
  noTimeIn: number;
  absent: number;
  totalPenaltyPhp: number;
  totalSessions: number;
};

/** Selectable summary CSV count columns (multi-select on export). */
export const SUMMARY_STATUS_COLUMNS = [
  "Present",
  "Late",
  "Late (Excused)",
  "No Time Out",
  "No Time In",
  "Absent",
] as const;

export type SummaryStatusColumn = (typeof SUMMARY_STATUS_COLUMNS)[number];

export const DEFAULT_SUMMARY_STATUS_COLUMNS: SummaryStatusColumn[] = [
  ...SUMMARY_STATUS_COLUMNS,
];

const SUMMARY_COLUMN_META: Record<
  SummaryStatusColumn,
  { header: string; value: (row: AttendanceSummaryExportRow) => number }
> = {
  Present: { header: "Present", value: (row) => row.present },
  Late: { header: "Late", value: (row) => row.late },
  "Late (Excused)": {
    header: "Late (Excused)",
    value: (row) => row.lateExcused,
  },
  "No Time Out": { header: "No Time Out", value: (row) => row.noTimeOut },
  "No Time In": { header: "No Time In", value: (row) => row.noTimeIn },
  Absent: { header: "Absent", value: (row) => row.absent },
};

export function normalizeSummaryStatusColumns(
  columns?: SummaryStatusColumn[] | null
): SummaryStatusColumn[] {
  if (!columns?.length) return [...DEFAULT_SUMMARY_STATUS_COLUMNS];
  const allowed = new Set<string>(SUMMARY_STATUS_COLUMNS);
  const unique: SummaryStatusColumn[] = [];
  for (const column of columns) {
    if (!allowed.has(column)) continue;
    if (!unique.includes(column)) unique.push(column);
  }
  return unique.length > 0 ? unique : [...DEFAULT_SUMMARY_STATUS_COLUMNS];
}

export type AttendanceSummaryCsvOptions = {
  /**
   * Total Sessions is only meaningful when rolling up multiple sub-sessions
   * (e.g. a main session export). Defaults to true when records span >1 session.
   */
  includeTotalSessions?: boolean;
  /** Which status count columns to include. Defaults to all. */
  summaryColumns?: SummaryStatusColumn[];
};

export function shouldIncludeTotalSessions(
  records: AttendanceReportRow[]
): boolean {
  const sessionIds = new Set(
    records.map((record) => record.session_id).filter(Boolean)
  );
  return sessionIds.size > 1;
}

export function buildAttendanceSummaryRows(
  records: AttendanceReportRow[]
): AttendanceSummaryExportRow[] {
  const byStudent = new Map<string, AttendanceSummaryExportRow>();

  for (const record of records) {
    const key = record.student_number;
    let row = byStudent.get(key);
    if (!row) {
      row = {
        student_number: record.student_number,
        student_name: record.student_name,
        department: record.department,
        year_level: record.year_level,
        present: 0,
        late: 0,
        lateExcused: 0,
        noTimeOut: 0,
        noTimeIn: 0,
        absent: 0,
        totalPenaltyPhp: 0,
        totalSessions: 0,
      };
      byStudent.set(key, row);
    }

    row.totalSessions++;
    const status = record.attendance_status;
    if (status === "Present") row.present++;
    else if (status === "Late") row.late++;
    else if (status === "Late (Excused)") row.lateExcused++;
    else if (status === "Absent" || status === "Voided") row.absent++;

    if (hasNoTimeOut(record.time_in, record.time_out)) {
      row.noTimeOut++;
    }
    if (hasNoTimeIn(record.time_in, record.time_out)) {
      row.noTimeIn++;
    }

    const penalty = assessRecordPenalty(record);
    if (penalty.reason !== "pending") {
      row.totalPenaltyPhp = Math.round((row.totalPenaltyPhp + penalty.amountPhp) * 100) / 100;
    }
  }

  return [...byStudent.values()].sort(compareByYearLevel);
}

function recordMatchesSummaryColumn(
  record: AttendanceReportRow,
  column: SummaryStatusColumn
): boolean {
  const status = record.attendance_status;
  switch (column) {
    case "Present":
      return status === "Present";
    case "Late":
      return status === "Late";
    case "Late (Excused)":
      return status === "Late (Excused)";
    case "Absent":
      return status === "Absent" || status === "Voided";
    case "No Time Out":
      return hasNoTimeOut(record.time_in, record.time_out);
    case "No Time In":
      return hasNoTimeIn(record.time_in, record.time_out);
  }
}

function summaryCountCell(value: number): string | number {
  return value > 0 ? value : "";
}

/** Summary sheet rows: header + per-person counts + grand total row. */
export function buildSummarySheetRows(
  records: AttendanceReportRow[],
  options?: AttendanceSummaryCsvOptions
): (string | number)[][] {
  const includeTotalSessions =
    options?.includeTotalSessions ?? shouldIncludeTotalSessions(records);
  const summaryColumns = normalizeSummaryStatusColumns(options?.summaryColumns);
  const matchedRecords = records.filter((record) =>
    summaryColumns.some((column) => recordMatchesSummaryColumn(record, column))
  );

  const rows: (string | number)[][] = [
    [
      "Student #",
      "Name",
      "Department",
      "Year Level",
      ...summaryColumns.map((column) => SUMMARY_COLUMN_META[column].header),
      "Total Penalty (PHP)",
      ...(includeTotalSessions ? ["Total Sessions"] : []),
    ],
  ];

  const summaryRows = buildAttendanceSummaryRows(matchedRecords).filter((row) =>
    summaryColumns.some(
      (column) => SUMMARY_COLUMN_META[column].value(row) > 0
    )
  );
  for (const row of summaryRows) {
    rows.push([
      row.student_number,
      row.student_name,
      row.department ?? "",
      row.year_level ?? "",
      ...summaryColumns.map((column) =>
        summaryCountCell(SUMMARY_COLUMN_META[column].value(row))
      ),
      row.totalPenaltyPhp > 0 ? row.totalPenaltyPhp.toFixed(2) : "",
      ...(includeTotalSessions ? [row.totalSessions] : []),
    ]);
  }

  const includedStudents = new Set(
    summaryRows.map((row) => row.student_number)
  );
  const grandTotal = sumFinalizedPenalties(
    matchedRecords
      .filter((record) => includedStudents.has(record.student_number))
      .map((record) => assessRecordPenalty(record))
  );
  if (summaryRows.length > 0) {
    rows.push([
      "",
      "",
      "",
      "",
      ...summaryColumns.map(() => ""),
      grandTotal > 0 ? grandTotal.toFixed(2) : "",
      ...(includeTotalSessions ? [""] : []),
    ]);
  }

  return rows;
}

const ROSTER_HEADERS = [
  "Student #",
  "Name",
  "Department",
  "Year Level",
  "Time In (PHT)",
  "Time Out (PHT)",
  "Scan By",
  "Status",
  "Penalty (PHP)",
] as const;

/** Single-session detail sheet (no Date/Session columns). */
export function buildSessionRosterSheetRows(
  rows: SessionAttendanceRow[],
  sessionPenalties?: PenaltySessionContext | null
): (string | number)[][] {
  const reportRows = sessionRowsToReportRows(
    rows,
    "",
    "",
    sessionPenalties ?? null
  ).sort(compareByYearLevel);
  const sheetRows: (string | number)[][] = [[...ROSTER_HEADERS]];

  for (const row of reportRows) {
    const penalty = assessRecordPenalty(row);
    sheetRows.push([
      row.student_number,
      row.student_name,
      row.department ?? "",
      row.year_level ?? "",
      exportTimeInCell(row.time_in, row.time_out),
      exportTimeOutCell(row.time_in, row.time_out),
      row.scan_by ?? "",
      row.attendance_status,
      exportPenaltyCell(penalty),
    ]);
  }

  const total = sumFinalizedPenalties(
    reportRows.map((row) => assessRecordPenalty(row))
  );
  if (reportRows.length > 0) {
    sheetRows.push([
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      PENALTY_TOTAL_LABEL,
      total.toFixed(2),
    ]);
  }

  return sheetRows;
}

export function sessionRowsToReportRows(
  rows: SessionAttendanceRow[],
  sessionTitle: string,
  date = "",
  sessionPenalties?: PenaltySessionContext | null
): AttendanceReportRow[] {
  return rows.map((row) => ({
    id: row.id,
    session_id: "",
    student_number: row.student_number,
    student_name: row.student_name,
    department: row.department,
    date,
    session_title: sessionTitle,
    year_level: row.year_level,
    time_in: row.time_in,
    time_out: row.time_out,
    scan_by: row.scan_by,
    attendance_status: row.attendance_status,
    person_kind: row.person_kind ?? "student",
    session_penalties: sessionPenalties ?? undefined,
  }));
}

/** Single-session detail sheet directly from AttendanceReportRow[] (no Date/Session columns). */
export function buildReportRosterSheetRows(
  records: AttendanceReportRow[],
  sessionPenalties?: PenaltySessionContext | null
): (string | number)[][] {
  const ordered = [...records].sort(compareByYearLevel);
  const sheetRows: (string | number)[][] = [[...ROSTER_HEADERS]];

  for (const row of ordered) {
    const penalty = assessRecordPenalty(row);
    sheetRows.push([
      row.student_number,
      row.student_name,
      row.department ?? "",
      row.year_level ?? "",
      exportTimeInCell(row.time_in, row.time_out),
      exportTimeOutCell(row.time_in, row.time_out),
      row.scan_by ?? "",
      row.attendance_status,
      exportPenaltyCell(penalty),
    ]);
  }

  const total = sumFinalizedPenalties(
    ordered.map((row) => assessRecordPenalty(row))
  );
  if (ordered.length > 0) {
    sheetRows.push([
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      PENALTY_TOTAL_LABEL,
      total.toFixed(2),
    ]);
  }

  return sheetRows;
}

export type WorkbookSheetsOptions = {
  exportMode: AttendanceExportMode;
  summaryColumns?: SummaryStatusColumn[];
  departmentFilter?: string | null;
  includeTotalSessions?: boolean;
  defaultSheetName?: string;
  isSingleSessionRoster?: boolean;
  sessionPenalties?: PenaltySessionContext | null;
};

/**
 * Builds XLSX sheets supporting:
 * - Specific department filter (e.g. "CCS") -> single sheet with filtered records
 * - "by_department" -> multi-sheet workbook (All Departments + one sheet per department)
 * - "all" / omitted -> single sheet with all records
 */
export function buildWorkbookSheets(
  records: AttendanceReportRow[],
  options: WorkbookSheetsOptions
): { name: string; rows: (string | number)[][] }[] {
  const mode = options.exportMode;
  const columns = normalizeSummaryStatusColumns(options.summaryColumns);
  const dept = options.departmentFilter;
  const defaultSheetName = options.defaultSheetName ?? "Attendance";

  function renderRows(recs: AttendanceReportRow[]): (string | number)[][] {
    if (mode === "summary") {
      return buildSummarySheetRows(recs, {
        includeTotalSessions: options.includeTotalSessions,
        summaryColumns: columns,
      });
    }
    if (options.isSingleSessionRoster) {
      return buildReportRosterSheetRows(recs, options.sessionPenalties);
    }
    return buildDetailedSheetRows(recs);
  }

  if (dept === "by_department") {
    const sheets: { name: string; rows: (string | number)[][] }[] = [];

    // 1. Overall combined sheet
    sheets.push({
      name: "All Departments",
      rows: renderRows(records),
    });

    // 2. Individual department sheets
    const byDept = new Map<string, AttendanceReportRow[]>();
    for (const record of records) {
      const d = record.department?.trim() || "Unassigned";
      let list = byDept.get(d);
      if (!list) {
        list = [];
        byDept.set(d, list);
      }
      list.push(record);
    }

    const sortedDepts = Array.from(byDept.keys()).sort();
    for (const d of sortedDepts) {
      const deptRecords = byDept.get(d) ?? [];
      sheets.push({
        name: d,
        rows: renderRows(deptRecords),
      });
    }

    return sheets;
  }

  const filtered =
    dept && dept !== "all"
      ? records.filter((r) => r.department === dept)
      : records;

  const sheetName = dept && dept !== "all" ? dept : defaultSheetName;
  return [{ name: sheetName, rows: renderRows(filtered) }];
}

