import fs from 'node:fs/promises';
import path from 'node:path';
import { ImportJobReport, RowReportEntry } from './types';

function escapeCsvCell(value: string | number | boolean | null): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatReportCsv(rows: readonly RowReportEntry[]): string {
  const header = [
    'row_number',
    'excel_row_number',
    'status',
    'item_name',
    'generic_name',
    'canonical_supplier',
    'canonical_manufacturer',
    'barcode',
    'pack_label',
    'base_unit',
    'units_per_pack',
    'schedule',
    'expiry_date',
    'cost_per_pack',
    'cost_per_base_unit',
    'total_opening_base_units',
    'already_loaded',
    'corrections',
    'reasons',
  ].join(',');

  const lines = rows.map((row) =>
    [
      row.rowNumber,
      row.excelRowNumber,
      row.outcome,
      row.itemName,
      row.genericName,
      row.canonicalSupplier,
      row.canonicalManufacturer,
      row.barcode,
      row.packLabel,
      row.baseUnit,
      row.unitsPerPack,
      row.schedule,
      row.expiryDate,
      row.costPerPack,
      row.costPerBaseUnit,
      row.totalOpeningBaseUnits,
      row.alreadyLoaded,
      row.corrections.join('; '),
      row.reasons.join('; '),
    ]
      .map(escapeCsvCell)
      .join(','),
  );

  return [header, ...lines].join('\n');
}

export async function writeReportFiles(
  report: ImportJobReport,
  reportDir: string,
): Promise<{ csvPath: string; jsonPath: string }> {
  await fs.mkdir(reportDir, { recursive: true });
  const safeJobId = report.summary.jobId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const csvPath = path.join(reportDir, `import-report-${safeJobId}.csv`);
  const jsonPath = path.join(reportDir, `import-report-${safeJobId}.json`);

  await fs.writeFile(csvPath, formatReportCsv(report.rows), 'utf8');
  await fs.writeFile(jsonPath, JSON.stringify(report, null, 2), 'utf8');

  return { csvPath, jsonPath };
}
