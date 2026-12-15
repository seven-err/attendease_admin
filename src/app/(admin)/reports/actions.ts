"use server";

import { writeAuditLog } from "@/lib/admin/audit";
import { getPortalProfile } from "@/lib/auth";
import { can, scopedDepartment } from "@/lib/permissions";
import {
  buildAttendanceExportFilename,
  buildDetailedSheetRows,
  buildSummarySheetRows,
  buildWorkbookSheets,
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
  summaryColumns?: SummaryStatusColumn[],
  departmentFilter?: string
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

  const scope = scopedDepartment(profile);
  const effectiveDept =
    scope ?? (departmentFilter?.trim() || params.department || "all");

  const queryParams: ReportsQueryParams = {
    ...params,
    department:
      scope ??
      (effectiveDept === "by_department"
        ? undefined
        : effectiveDept !== "all"
          ? effectiveDept
          : undefined),
  };

  const records = await getFilteredReportRecordsForExport(
    queryParams,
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
    department: effectiveDept,
    exportMode: mode,
  });

  const sheets = buildWorkbookSheets(records, {
    exportMode: mode,
    summaryColumns: columns,
    departmentFilter: effectiveDept,
    defaultSheetName: "Reports",
    includeTotalSessions: sessionIds.length > 1,
  });

  await writeAuditLog(profile, {
    action: "attendance.export",
    targetType: "reports",
    department:
      effectiveDept !== "all" && effectiveDept !== "by_department"
        ? effectiveDept
        : null,
    metadata: {
      count: records.length,
      sessionCount: sessionIds.length,
      departmentFilter: effectiveDept,
      exportMode: mode,
      summaryColumns: mode === "summary" ? columns : undefined,
    },
  });

  return {
    success: true as const,
    file: buildXlsxBase64(sheets),
    filename,
  };
}
