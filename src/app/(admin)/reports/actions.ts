"use server";

import { getPortalProfile } from "@/lib/auth";
import { can, scopedDepartment } from "@/lib/permissions";
import {
  buildAttendanceExportFilename,
  buildDetailedSheetRows,
  buildSummarySheetRows,
  normalizeSummaryStatusColumns,
  type AttendanceExportMode,
  type SummaryStatusColumn,
} from "@/lib/export-attendance";
import { buildXlsxBase64 } from "@/lib/export-xlsx";
import {
  getFilteredReportRecordsForExport,
  getReportsPageData,
  type ReportsQueryParams,
} from "@/lib/data/reports";

function applyDepartmentScope(
  profile: Awaited<ReturnType<typeof getPortalProfile>>,
  params: ReportsQueryParams
): ReportsQueryParams {
  const scope = scopedDepartment(profile);
  if (!scope) return params;
  return { ...params, department: scope };
}

export async function refreshReports(params: ReportsQueryParams) {
  const profile = await getPortalProfile();
  if (!profile || !can(profile, "reports.view")) {
    return { success: false as const, error: "Unauthorized." };
  }

  const data = await getReportsPageData(applyDepartmentScope(profile, params));

  return {
    success: true as const,
    ...data,
  };
}

export type ReportExportResult =
  | { success: true; file: string; filename: string }
  | { success: false; error: string };

export async function exportReports(
  params: ReportsQueryParams,
  sessionIds: string[],
  sessionTitles: Record<string, string>,
  exportMode: AttendanceExportMode = "detailed",
  summaryColumns?: SummaryStatusColumn[]
): Promise<ReportExportResult> {
  const profile = await getPortalProfile();
  if (!profile || !can(profile, "reports.export")) {
    return {
      success: false as const,
      error: "You don't have permission to export reports.",
    };
  }

  const mode: AttendanceExportMode =
    exportMode === "summary" ? "summary" : "detailed";
  const columns = normalizeSummaryStatusColumns(summaryColumns);

  const records = await getFilteredReportRecordsForExport(
    applyDepartmentScope(profile, params),
    sessionIds
  );

  if (records.length === 0) {
    return { success: false as const, error: "No records to export." };
  }

  const dateLabel =
    params.fromDate === params.toDate
      ? params.fromDate
      : `${params.fromDate}_to_${params.toDate}`;
  const singleTitle =
    sessionIds.length === 1
      ? (sessionTitles[sessionIds[0]] ?? "attendance-report")
      : "attendance-report";

  const filename = buildAttendanceExportFilename({
    sessionTitle: singleTitle,
    date: dateLabel,
    statusFilter: params.status,
    exportMode: mode,
  });

  const sheetRows =
    mode === "summary"
      ? buildSummarySheetRows(records, {
          // Total Sessions only applies when rolling up multiple sessions
          // (typically sub-sessions under a main session).
          includeTotalSessions: sessionIds.length > 1,
          summaryColumns: columns,
        })
      : buildDetailedSheetRows(records);

  return {
    success: true as const,
    file: buildXlsxBase64([{ name: "Reports", rows: sheetRows }]),
    filename,
  };
}
