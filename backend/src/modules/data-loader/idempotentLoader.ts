import path from 'node:path';
import { readClientImportFile } from './excelReader';
import { normalizeRow } from './normalizer';
import { writeReportFiles } from './reportWriter';
import {
  DataLoadJobPayload,
  ImportJobReport,
  ImportStoragePort,
  RowReportEntry,
  SITE_CODES,
} from './types';

export interface RunDataLoadResult {
  report: ImportJobReport;
  csvPath?: string;
  jsonPath?: string;
}

export async function runDataLoad(
  payload: DataLoadJobPayload,
  storage: ImportStoragePort,
  logger: Pick<Console, 'log'> = console,
): Promise<RunDataLoadResult> {
  const referenceDate = payload.referenceDate ?? new Date().toISOString().slice(0, 10);
  const workbook = await readClientImportFile(payload.filePath);

  logger.log(
    `[DataLoader] Job ${payload.jobId}: read ${workbook.rows.length} data rows from ${path.basename(payload.filePath)} (sheet "${workbook.sheetName}")`,
  );

  await storage.prepareCompany?.(payload.companyId);

  // Detect duplicate barcodes across the dataset (excluding blank and truncated scientific notation)
  const barcodeCounts = new Map<string, number>();
  for (const raw of workbook.rows) {
    const bc = raw.barcd.trim();
    if (!bc || raw.barcdWasScientific || bc === '8901230000000') {
      continue;
    }
    barcodeCounts.set(bc, (barcodeCounts.get(bc) ?? 0) + 1);
  }
  const duplicateBarcodes = new Set<string>();
  for (const [bc, count] of barcodeCounts.entries()) {
    if (count > 1) {
      duplicateBarcodes.add(bc);
    }
  }

  let loadedCount = 0;
  let correctedCount = 0;
  let skippedCount = 0;
  let suppliersUpserted = 0;
  let itemsUpserted = 0;
  let batchesUpserted = 0;
  let movementsPosted = 0;
  let movementsSkippedIdempotent = 0;

  const rowEntries: RowReportEntry[] = [];

  for (const raw of workbook.rows) {
    const normalized = normalizeRow(raw, duplicateBarcodes, referenceDate);

    let totalOpeningBaseUnits = 0;
    for (const site of SITE_CODES) {
      totalOpeningBaseUnits += normalized.siteBaseQuantities[site];
    }

    let alreadyLoaded = false;

    if (normalized.outcome === 'skipped') {
      skippedCount++;
    } else {
      if (normalized.outcome === 'corrected') {
        correctedCount++;
      } else {
        loadedCount++;
      }

      const supplierRes = await storage.ensureSupplier(
        payload.companyId,
        normalized.canonicalSupplier,
      );
      if (supplierRes.created) {
        suppliersUpserted++;
      }

      const pack = normalized.pack!;
      const itemKey = `${normalized.itemName.toUpperCase()}::${normalized.canonicalManufacturer.toUpperCase()}::${pack.baseUnit.toUpperCase()}`;
      const itemRes = await storage.ensureItem(payload.companyId, {
        itemKey,
        name: normalized.itemName,
        genericName: normalized.genericName,
        manufacturer: normalized.canonicalManufacturer,
        barcode: normalized.barcode,
        schedule: normalized.schedule,
        baseUnit: pack.baseUnit,
        packLabel: pack.packLabel,
        unitsPerPack: pack.unitsPerPack,
      });
      if (itemRes.created) {
        itemsUpserted++;
      }

      await storage.ensureItemSupplier?.(payload.companyId, itemRes.id, supplierRes.id);

      const batchNumber = `LEGACY-R${String(normalized.rowNumber).padStart(4, '0')}`;
      const batchRes = await storage.ensureBatch(payload.companyId, {
        itemId: itemRes.id,
        batchNumber,
        expiryDate: normalized.expiryDate!,
        costPerBaseUnit: normalized.costPerBaseUnit,
        sourceFingerprint: normalized.fingerprint,
      });
      if (batchRes.created) {
        batchesUpserted++;
      } else {
        alreadyLoaded = true;
      }

      for (const site of SITE_CODES) {
        const qty = normalized.siteBaseQuantities[site];
        if (qty <= 0) {
          continue;
        }
        const idempotencyKey = `OPENING::${workbook.fileFingerprint.slice(0, 16)}::R${normalized.rowNumber}::${site}`;
        const movRes = await storage.postOpeningStockIfAbsent(payload.companyId, {
          idempotencyKey,
          itemId: itemRes.id,
          siteCode: site,
          batchId: batchRes.id,
          quantityDelta: qty,
          performedBy: payload.performedBy,
          sourceRowNumber: normalized.rowNumber,
        });
        if (movRes.posted) {
          movementsPosted++;
        } else {
          movementsSkippedIdempotent++;
          alreadyLoaded = true;
        }
      }
    }

    rowEntries.push({
      rowNumber: normalized.rowNumber,
      excelRowNumber: normalized.excelRowNumber,
      outcome: normalized.outcome,
      itemName: normalized.itemName,
      genericName: normalized.genericName,
      canonicalSupplier: normalized.canonicalSupplier,
      canonicalManufacturer: normalized.canonicalManufacturer,
      barcode: normalized.barcode,
      packLabel: normalized.pack?.packLabel ?? null,
      baseUnit: normalized.pack?.baseUnit ?? null,
      unitsPerPack: normalized.pack?.unitsPerPack ?? null,
      schedule: normalized.schedule,
      expiryDate: normalized.expiryDate,
      costPerPack: normalized.costPerPack,
      costPerBaseUnit: normalized.costPerBaseUnit,
      totalOpeningBaseUnits,
      alreadyLoaded,
      corrections: normalized.corrections,
      reasons: normalized.reasons,
    });
  }

  await storage.commitRun?.(payload.companyId);

  const report: ImportJobReport = {
    summary: {
      jobId: payload.jobId,
      companyId: payload.companyId,
      fileName: path.basename(payload.filePath),
      fileFingerprint: workbook.fileFingerprint,
      referenceDate,
      totalRows: workbook.rows.length,
      loadedCount,
      correctedCount,
      skippedCount,
      suppliersUpserted,
      itemsUpserted,
      batchesUpserted,
      movementsPosted,
      movementsSkippedIdempotent,
    },
    rows: rowEntries,
  };

  await storage.saveJobReport(report);

  let csvPath: string | undefined;
  let jsonPath: string | undefined;
  if (payload.reportDir) {
    const written = await writeReportFiles(report, payload.reportDir);
    csvPath = written.csvPath;
    jsonPath = written.jsonPath;
  }

  return { report, csvPath, jsonPath };
}
