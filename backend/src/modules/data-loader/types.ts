export type SiteCode = 'S01' | 'S02' | 'S03' | 'S04' | 'S05' | 'S06' | 'WH';

export const SITE_CODES: readonly SiteCode[] = [
  'S01',
  'S02',
  'S03',
  'S04',
  'S05',
  'S06',
  'WH',
] as const;

export type RowOutcome = 'loaded' | 'corrected' | 'skipped';

export type ScheduleClassification = 'NONE' | 'SCHEDULE_H';

export interface RawImportRow {
  rowNumber: number; // 1-based Excel data row index (1..3214)
  excelRowNumber: number; // Excel worksheet row number (2..3215)
  itemNm: string;
  genNm: string;
  mfr: string;
  barcd: string;
  barcdWasScientific: boolean;
  pk: string;
  sch: string;
  exp: string;
  quantitiesRaw: Record<SiteCode, string>;
  quantitiesNum: Record<SiteCode, number | null>;
  costRaw: string;
  costNum: number | null;
  supp: string;
  fingerprint: string;
}

export interface ParsedExcelWorkbook {
  sheetName: string;
  headers: string[];
  fileFingerprint: string;
  rows: RawImportRow[];
}

export interface ParsedPack {
  raw: string;
  packLabel: string;
  unitsPerPack: number;
  baseUnit: string;
  corrected: boolean;
}

export interface NormalizedRowResult {
  rowNumber: number;
  excelRowNumber: number;
  fingerprint: string;
  outcome: RowOutcome;
  itemName: string;
  genericName: string | null;
  canonicalManufacturer: string;
  canonicalSupplier: string;
  barcode: string | null;
  barcodeWarning: string | null;
  pack: ParsedPack | null;
  schedule: ScheduleClassification;
  expiryDate: string | null; // YYYY-MM-DD
  costPerPack: number | null;
  costPerBaseUnit: number | null;
  siteBaseQuantities: Record<SiteCode, number>;
  corrections: string[];
  reasons: string[];
}

export interface RowReportEntry {
  rowNumber: number;
  excelRowNumber: number;
  outcome: RowOutcome;
  itemName: string;
  genericName: string | null;
  canonicalSupplier: string;
  canonicalManufacturer: string;
  barcode: string | null;
  packLabel: string | null;
  baseUnit: string | null;
  unitsPerPack: number | null;
  schedule: ScheduleClassification;
  expiryDate: string | null;
  costPerPack: number | null;
  costPerBaseUnit: number | null;
  totalOpeningBaseUnits: number;
  alreadyLoaded: boolean;
  corrections: string[];
  reasons: string[];
}

export interface ImportReportSummary {
  jobId: string;
  companyId: string;
  fileName: string;
  fileFingerprint: string;
  referenceDate: string;
  totalRows: number;
  loadedCount: number;
  correctedCount: number;
  skippedCount: number;
  suppliersUpserted: number;
  itemsUpserted: number;
  batchesUpserted: number;
  movementsPosted: number;
  movementsSkippedIdempotent: number;
}

export interface ImportJobReport {
  summary: ImportReportSummary;
  rows: RowReportEntry[];
}

export interface DataLoadJobPayload {
  jobId: string;
  companyId: string;
  filePath: string;
  performedBy: string;
  referenceDate?: string; // ISO YYYY-MM-DD
  reportDir?: string;
}

export interface ImportStoragePort {
  prepareCompany?(companyId: string): Promise<void>;
  ensureSupplier(companyId: string, name: string): Promise<{ id: string; created: boolean }>;
  ensureItem(
    companyId: string,
    input: {
      itemKey: string;
      name: string;
      genericName: string | null;
      manufacturer: string;
      barcode: string | null;
      schedule: ScheduleClassification;
      baseUnit: string;
      packLabel: string;
      unitsPerPack: number;
    },
  ): Promise<{ id: string; created: boolean; variantCreated?: boolean }>;
  ensureItemSupplier?(
    companyId: string,
    itemId: string,
    supplierId: string,
  ): Promise<void>;
  ensureBatch(
    companyId: string,
    input: {
      itemId: string;
      batchNumber: string;
      expiryDate: string;
      costPerBaseUnit: number | null;
      sourceFingerprint: string;
    },
  ): Promise<{ id: string; created: boolean }>;
  postOpeningStockIfAbsent(
    companyId: string,
    input: {
      idempotencyKey: string;
      itemId: string;
      siteCode: SiteCode;
      batchId: string;
      quantityDelta: number;
      performedBy: string;
      sourceRowNumber: number;
    },
  ): Promise<{ posted: boolean }>;
  commitRun?(companyId: string): Promise<void>;
  saveJobReport(report: ImportJobReport): Promise<void>;
  getJobReport(companyId: string, jobId: string): Promise<ImportJobReport | null>;
  listJobReports(companyId: string): Promise<ImportReportSummary[]>;
}
