import path from 'node:path';
import { readClientImportFile } from './excelReader';
import { normalizeRow, parseStrictIsoDate } from './normalizer';
import { writeReportFiles } from './reportWriter';
import {
  DataLoadJobPayload,
  DuplicateBarcodePolicy,
  ImportJobReport,
  ImportRunSession,
  ImportStoragePort,
  RowReportEntry,
  SITE_CODES,
} from './types';

export interface RunDataLoadResult {
  report: ImportJobReport;
  csvPath?: string;
  jsonPath?: string;
}

export function resolveDuplicateBarcodePolicy(
  policy?: string,
): DuplicateBarcodePolicy {
  if (policy === undefined) {
    return 'clear';
  }
  if (policy === 'clear' || policy === 'reject') {
    return policy;
  }
  throw new Error(
    `Invalid duplicateBarcodePolicy "${policy}": expected "clear" or "reject"`,
  );
}

export async function runDataLoad(
  payload: DataLoadJobPayload,
  storage: ImportStoragePort,
  logger: Pick<Console, 'log'> = console,
): Promise<RunDataLoadResult> {
  const referenceDate = payload.referenceDate
    ? parseStrictIsoDate(payload.referenceDate)
    : new Date().toISOString().slice(0, 10);
  const duplicateBarcodePolicy = resolveDuplicateBarcodePolicy(
    payload.duplicateBarcodePolicy,
  );
  const fileName = path.basename(payload.filePath);

  let fileFingerprint: string | undefined;
  let session: ImportRunSession | null = null;

  try {
    await storage.markJobProcessing?.(payload.companyId, payload.jobId);

    const workbook = await readClientImportFile(payload.filePath);
    fileFingerprint = workbook.fileFingerprint;

    logger.log(
      `[DataLoader] Job ${payload.jobId}: read ${workbook.rows.length} data rows from ${fileName} (sheet "${workbook.sheetName}")`,
    );

    session = await storage.beginRun(payload.companyId);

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

    const fileNamespace = workbook.fileFingerprint.slice(0, 12).toUpperCase();
    const rowEntries: RowReportEntry[] = [];

    for (const raw of workbook.rows) {
      const normalized = normalizeRow(
        raw,
        duplicateBarcodes,
        referenceDate,
        duplicateBarcodePolicy,
      );

      let totalOpeningBaseUnits = 0;
      for (const site of SITE_CODES) {
        totalOpeningBaseUnits += normalized.siteBaseQuantities[site];
      }

      let outcome = normalized.outcome;
      let barcode = normalized.barcode;
      const corrections = [...normalized.corrections];
      const reasons = [...normalized.reasons];
      let alreadyLoaded = false;

      const pack = normalized.pack;
      const itemKey = pack
        ? `${normalized.itemName.toUpperCase()}::${normalized.canonicalManufacturer.toUpperCase()}::${pack.baseUnit.toUpperCase()}`
        : '';

      if (
        outcome !== 'skipped' &&
        barcode &&
        session.findBarcodeConflict?.(barcode, itemKey)
      ) {
        if (duplicateBarcodePolicy === 'reject') {
          reasons.push(`DUPLICATE_BARCODE_REJECTED:${barcode}`);
          outcome = 'skipped';
        } else {
          corrections.push(`DUPLICATE_BARCODE_CLEARED:${barcode}`);
          if (outcome === 'loaded') {
            outcome = 'corrected';
          }
        }
        barcode = null;
      }

      if (outcome === 'skipped') {
        skippedCount++;
      } else {
        if (outcome === 'corrected') {
          correctedCount++;
        } else {
          loadedCount++;
        }

        const supplierRes = await session.ensureSupplier(normalized.canonicalSupplier);
        if (supplierRes.created) {
          suppliersUpserted++;
        }

        const itemRes = await session.ensureItem({
          itemKey,
          name: normalized.itemName,
          genericName: normalized.genericName,
          manufacturer: normalized.canonicalManufacturer,
          barcode,
          schedule: normalized.schedule,
          baseUnit: pack!.baseUnit,
          packLabel: pack!.packLabel,
          unitsPerPack: pack!.unitsPerPack,
        });
        if (itemRes.created) {
          itemsUpserted++;
        }

        await session.ensureItemSupplier?.(itemRes.id, supplierRes.id);

        const batchNumber = `LEGACY-${fileNamespace}-R${String(normalized.rowNumber).padStart(4, '0')}`;
        const batchRes = await session.ensureBatch({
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
          const movRes = await session.postOpeningStockIfAbsent({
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
        outcome,
        itemName: normalized.itemName,
        genericName: normalized.genericName,
        canonicalSupplier: normalized.canonicalSupplier,
        canonicalManufacturer: normalized.canonicalManufacturer,
        barcode,
        packLabel: pack?.packLabel ?? null,
        baseUnit: pack?.baseUnit ?? null,
        unitsPerPack: pack?.unitsPerPack ?? null,
        schedule: normalized.schedule,
        expiryDate: normalized.expiryDate,
        costPerPack: normalized.costPerPack,
        costPerBaseUnit: normalized.costPerBaseUnit,
        totalOpeningBaseUnits,
        alreadyLoaded,
        corrections,
        reasons,
      });
    }

    const report: ImportJobReport = {
      summary: {
        jobId: payload.jobId,
        companyId: payload.companyId,
        fileName,
        fileFingerprint: workbook.fileFingerprint,
        referenceDate,
        performedBy: payload.performedBy,
        duplicateBarcodePolicy,
        status: 'completed',
        errorMessage: null,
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

    await session.commitAndSaveReport(report);

    let csvPath: string | undefined;
    let jsonPath: string | undefined;
    if (payload.reportDir) {
      const written = await writeReportFiles(report, payload.reportDir);
      csvPath = written.csvPath;
      jsonPath = written.jsonPath;
    }

    return { report, csvPath, jsonPath };
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    await storage.markJobFailed?.({
      jobId: payload.jobId,
      companyId: payload.companyId,
      fileName,
      fileFingerprint,
      referenceDate,
      performedBy: payload.performedBy,
      errorMessage,
    });
    throw err;
  } finally {
    await session?.dispose?.();
  }
}
