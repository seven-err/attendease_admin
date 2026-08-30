import * as XLSX from "xlsx";

export type XlsxSheetInput = {
  /** Sheet tab name (trimmed to Excel's 31-char limit). */
  name: string;
  rows: (string | number | null | undefined)[][];
};

/**
 * Build an .xlsx workbook from row arrays and return it as base64 so server
 * actions can hand the binary to the client without custom serialization.
 */
export function buildXlsxBase64(sheets: XlsxSheetInput[]): string {
  const workbook = XLSX.utils.book_new();

  const usedNames = new Set<string>();
  for (const sheet of sheets) {
    const rows = sheet.rows.map((row) =>
      row.map((cell) => (cell === null || cell === undefined ? "" : cell))
    );
    const worksheet = XLSX.utils.aoa_to_sheet(rows);

    const name = sanitizeSheetName(sheet.name, usedNames);
    usedNames.add(name);
    XLSX.utils.book_append_sheet(workbook, worksheet, name);
  }

  const buffer = XLSX.write(workbook, {
    type: "buffer",
    bookType: "xlsx",
  }) as Buffer;

  return Buffer.from(buffer).toString("base64");
}

/** Excel sheet names: max 31 chars, no : \ / ? * [ ] and no duplicates. */
function sanitizeSheetName(name: string, used: Set<string>): string {
  let cleaned = name.replace(/[:\\/?*[\]]/g, " ").trim().slice(0, 31);
  if (!cleaned) cleaned = "Sheet";
  let candidate = cleaned;
  let suffix = 2;
  while (used.has(candidate)) {
    const tail = ` (${suffix++})`;
    candidate = cleaned.slice(0, 31 - tail.length) + tail;
  }
  return candidate;
}
