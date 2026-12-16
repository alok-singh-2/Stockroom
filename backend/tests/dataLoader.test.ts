import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signAuthToken } from '../src/lib/auth';
import { runDataLoad } from '../src/modules/data-loader/idempotentLoader';
import { processDataLoadJob } from '../src/modules/data-loader/importWorker';
import { InMemoryImportStorage } from '../src/modules/data-loader/inMemoryStorage';
import {
  canonicalizeManufacturer,
  canonicalizeSupplier,
  normalizeRow,
  normalizeSchedule,
  parseExpiryDate,
  parsePack,
  parseStrictIsoDate,
} from '../src/modules/data-loader/normalizer';
import { PrismaImportStorage } from '../src/modules/data-loader/prismaStorage';
import { DataLoadJobPayload, RawImportRow, SITE_CODES } from '../src/modules/data-loader/types';
import { createApp } from '../src/server';
import { generate3214RowFixtureWorkbook, writeTestWorkbook } from './fixtures/sampleWorkbook';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'stockroom-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeRow(overrides: Partial<RawImportRow> = {}): RawImportRow {
  return {
    rowNumber: 1,
    excelRowNumber: 2,
    itemNm: 'CIPROFLOXACIN 500MG TAB 10S',
    genNm: 'Ciprofloxacin',
    mfr: 'Narmada Formulations',
    barcd: '8901234504934',
    barcdWasScientific: false,
    pk: 'Strip of 10',
    sch: 'H',
    exp: '31-01-2028',
    quantitiesRaw: {
      S01: '0',
      S02: '3',
      S03: '14',
      S04: '0',
      S05: '131',
      S06: '10',
      WH: '8',
    },
    quantitiesNum: {
      S01: 0,
      S02: 3,
      S03: 14,
      S04: 0,
      S05: 131,
      S06: 10,
      WH: 8,
    },
    costRaw: '252.1',
    costNum: 252.1,
    supp: 'Nashik Pharma Distributors',
    fingerprint: 'fp-1',
    ...overrides,
  };
}

describe('Data Loader Normalizer', () => {
  it('canonicalizes messy supplier and manufacturer names', () => {
    expect(canonicalizeSupplier('OM DISTR')).toEqual({
      canonical: 'Om Distributors',
      corrected: true,
    });
    expect(canonicalizeSupplier('PDH')).toEqual({
      canonical: 'Panchavati Drug House',
      corrected: true,
    });
    expect(canonicalizeSupplier('NPD')).toEqual({
      canonical: 'Nashik Pharma Distributors',
      corrected: true,
    });
    expect(canonicalizeSupplier('S.S.Medical Ag.')).toEqual({
      canonical: 'Shree Sai Medical Agencies',
      corrected: true,
    });
    expect(canonicalizeManufacturer('N.Star H/C')).toEqual({
      canonical: 'Northstar Healthcare',
      corrected: true,
    });
    expect(canonicalizeManufacturer('O.V.Pharma')).toEqual({
      canonical: 'Orchid Valley Pharma',
      corrected: true,
    });
  });

  it('expands MM/YY and Mon-YYYY expiry dates to last calendar day of month', () => {
    expect(parseExpiryDate('02/28')).toEqual({
      isoDate: '2028-02-29',
      corrected: true,
    });
    expect(parseExpiryDate('06/27')).toEqual({
      isoDate: '2027-06-30',
      corrected: true,
    });
    expect(parseExpiryDate('Dec-2026')).toEqual({
      isoDate: '2026-12-31',
      corrected: true,
    });
    expect(parseExpiryDate('31-08-2028')).toEqual({
      isoDate: '2028-08-31',
      corrected: false,
    });
  });

  it('strictly validates referenceDate as real ISO YYYY-MM-DD calendar date', () => {
    expect(parseStrictIsoDate('2026-12-15')).toBe('2026-12-15');
    expect(parseStrictIsoDate('2028-02-29')).toBe('2028-02-29');
    expect(() => parseStrictIsoDate('2026-02-29')).toThrow(/YYYY-MM-DD/);
    expect(() => parseStrictIsoDate('2026-04-31')).toThrow(/YYYY-MM-DD/);
    expect(() => parseStrictIsoDate('15-12-2026')).toThrow(/YYYY-MM-DD/);
    expect(() => parseStrictIsoDate('not-a-date')).toThrow(/YYYY-MM-DD/);
  });

  it('never classifies items as Schedule H1 before Dr. Deshpande confirmation', () => {
    for (const raw of ['H', 'h', 'SCH-H', 'Y']) {
      const res = normalizeSchedule(raw);
      expect(res.schedule).toBe('SCHEDULE_H');
      expect(res.schedule).not.toContain('H1');
    }
    expect(normalizeSchedule('')).toEqual({ schedule: 'NONE', corrected: false });
  });

  it('parses diverse free-text pack sizes into unitsPerPack and baseUnit', () => {
    expect(parsePack('STRIP OF 30', 'Atorvastatin Tab 20 mg')).toMatchObject({
      unitsPerPack: 30,
      baseUnit: 'TABLET',
    });
    expect(parsePack('1x15', 'SALBUTAMOL 2MG TAB 15S')).toMatchObject({
      unitsPerPack: 15,
      baseUnit: 'TABLET',
    });
    expect(parsePack('5 x 2ML', 'FUROSEMIDE INJ 2ML')).toMatchObject({
      unitsPerPack: 5,
      baseUnit: 'AMPOULE',
    });
    expect(parsePack('BOTTLE', 'AMBROXOL SYP 100ML')).toMatchObject({
      unitsPerPack: 1,
      baseUnit: 'BOTTLE',
    });
    expect(parsePack('BOX', 'PARACETAMOL 500MG')).toBeNull();
    expect(parsePack('2x10x5', 'PARACETAMOL 500MG')).toBeNull();
    expect(parsePack('', 'PARACETAMOL 500MG')).toBeNull();
  });

  it('skips rows with unparseable pack conversions without guessing', () => {
    const unknownPk = normalizeRow(makeRow({ pk: 'LOOSE BOX' }), new Set(), '2026-12-15');
    expect(unknownPk.outcome).toBe('skipped');
    expect(unknownPk.pack).toBeNull();
    expect(unknownPk.reasons).toContain('UNPARSEABLE_PACK:LOOSE BOX');
  });

  it('enforces ItemVariant unitsPerPack consistency without overwriting', async () => {
    const storage = new InMemoryImportStorage();
    const session = await storage.beginRun('greenkettle');
    try {
      await session.ensureItem({
        itemKey: 'PARACETAMOL::AARAVYA::TABLET',
        name: 'Paracetamol 500mg',
        genericName: 'Paracetamol',
        manufacturer: 'Aaravya Pharma',
        barcode: null,
        schedule: 'NONE',
        baseUnit: 'TABLET',
        packLabel: 'Strip of 10',
        unitsPerPack: 10,
      });

      await expect(
        session.ensureItem({
          itemKey: 'PARACETAMOL::AARAVYA::TABLET',
          name: 'Paracetamol 500mg',
          genericName: 'Paracetamol',
          manufacturer: 'Aaravya Pharma',
          barcode: null,
          schedule: 'NONE',
          baseUnit: 'TABLET',
          packLabel: 'Strip of 10',
          unitsPerPack: 15,
        }),
      ).rejects.toThrow(/Pack conversion mismatch/);
    } finally {
      await session.dispose?.();
    }
  });

  it('clears scientific-notation 8901230000000 barcodes and marks row corrected', () => {
    const row = makeRow({
      barcd: '8901230000000',
      barcdWasScientific: true,
    });
    const res = normalizeRow(row, new Set(), '2026-12-15');
    expect(res.outcome).toBe('corrected');
    expect(res.barcode).toBeNull();
    expect(res.corrections.some((c) => c.startsWith('CORRUPTED_SCIENTIFIC_BARCODE'))).toBe(true);
  });

  it('enforces explicit duplicate-barcode clear and reject policies', async () => {
    const dir = await makeTempDir();
    const dupFile = await writeTestWorkbook(path.join(dir, 'dup-barcodes.xlsx'), [
      { itemNm: 'DRUG ALPHA 10MG TAB', barcd: '8901111111111', qtyWh: 10 },
      { itemNm: 'DRUG BETA 20MG TAB', barcd: '8901111111111', qtyWh: 20 },
      { itemNm: 'DRUG GAMMA 30MG TAB', barcd: '8902222222222', qtyWh: 5 },
    ]);

    // Policy 1: 'clear' (default) clears duplicate barcodes and loads stock as corrected
    const clearStorage = new InMemoryImportStorage();
    const clearRes = await runDataLoad(
      {
        jobId: 'dup-clear',
        companyId: 'greenkettle',
        filePath: dupFile,
        performedBy: 'pratik.singh',
        referenceDate: '2026-12-15',
        duplicateBarcodePolicy: 'clear',
      },
      clearStorage,
    );
    expect(clearRes.report.summary.correctedCount).toBe(2);
    expect(clearRes.report.summary.loadedCount).toBe(1);
    expect(clearRes.report.summary.skippedCount).toBe(0);
    expect(clearRes.report.rows[0].barcode).toBeNull();
    expect(clearRes.report.rows[0].corrections).toContain('DUPLICATE_BARCODE_CLEARED:8901111111111');
    expect(clearRes.report.rows[1].barcode).toBeNull();
    expect(clearRes.report.rows[2].barcode).toBe('8902222222222');
    expect(clearStorage.getSnapshotCounts('greenkettle').totalStockUnits).toBe(35);

    // Policy 2: 'reject' skips rows with duplicate barcodes and posts zero stock for them
    const rejectStorage = new InMemoryImportStorage();
    const rejectRes = await runDataLoad(
      {
        jobId: 'dup-reject',
        companyId: 'greenkettle',
        filePath: dupFile,
        performedBy: 'pratik.singh',
        referenceDate: '2026-12-15',
        duplicateBarcodePolicy: 'reject',
      },
      rejectStorage,
    );
    expect(rejectRes.report.summary.skippedCount).toBe(2);
    expect(rejectRes.report.summary.loadedCount).toBe(1);
    expect(rejectRes.report.rows[0].reasons).toContain('DUPLICATE_BARCODE_REJECTED:8901111111111');
    expect(rejectRes.report.rows[1].reasons).toContain('DUPLICATE_BARCODE_REJECTED:8901111111111');
    expect(rejectStorage.getSnapshotCounts('greenkettle').totalStockUnits).toBe(5);

    // Cross-file duplicate barcode check against already persisted item
    const secondFile = await writeTestWorkbook(path.join(dir, 'dup-cross-file.xlsx'), [
      { itemNm: 'DRUG DELTA 50MG TAB', barcd: '8902222222222', qtyWh: 12 },
    ]);
    const crossReject = await runDataLoad(
      {
        jobId: 'dup-cross-reject',
        companyId: 'greenkettle',
        filePath: secondFile,
        performedBy: 'pratik.singh',
        referenceDate: '2026-12-15',
        duplicateBarcodePolicy: 'reject',
      },
      rejectStorage,
    );
    expect(crossReject.report.summary.skippedCount).toBe(1);
    expect(crossReject.report.rows[0].reasons).toContain('DUPLICATE_BARCODE_REJECTED:8902222222222');
    expect(rejectStorage.getSnapshotCounts('greenkettle').totalStockUnits).toBe(5);
  });

  it('skips rows with negative stock, decimal stock, or past expiry with explicit reasons', () => {
    const neg = normalizeRow(
      makeRow({
        quantitiesRaw: { S01: '-5', S02: '0', S03: '0', S04: '0', S05: '0', S06: '0', WH: '0' },
        quantitiesNum: { S01: -5, S02: 0, S03: 0, S04: 0, S05: 0, S06: 0, WH: 0 },
      }),
      new Set(),
      '2026-12-15',
    );
    expect(neg.outcome).toBe('skipped');
    expect(neg.reasons).toContain('NEGATIVE_STOCK_S01:-5');

    const dec = normalizeRow(
      makeRow({
        quantitiesRaw: { S01: '0.25', S02: '0', S03: '0', S04: '0', S05: '0', S06: '0', WH: '0' },
        quantitiesNum: { S01: 0.25, S02: 0, S03: 0, S04: 0, S05: 0, S06: 0, WH: 0 },
      }),
      new Set(),
      '2026-12-15',
    );
    expect(dec.outcome).toBe('skipped');
    expect(dec.reasons).toContain('DECIMAL_STOCK_S01:0.25');

    const past = normalizeRow(makeRow({ exp: '02/25' }), new Set(), '2026-12-15');
    expect(past.outcome).toBe('skipped');
    expect(past.reasons).toContain('PAST_EXPIRY:2025-02-28');
  });

  it('marks clean rows as loaded', () => {
    const clean = normalizeRow(makeRow(), new Set(), '2026-12-15');
    expect(clean.outcome).toBe('loaded');
    expect(clean.corrections).toEqual([]);
    expect(clean.reasons).toEqual([]);
  });
});

describe('Data Loader Batch Identity, Atomicity, Concurrency & 3,214-Row End-to-End', () => {
  it('loads all 3,214 rows from a deterministic workbook fixture and is 100% idempotent when run twice', async () => {
    const fixtureDir = await makeTempDir('stockroom-fixture-');
    const reportDir = await makeTempDir('stockroom-reports-');
    const fixturePath = await generate3214RowFixtureWorkbook(fixtureDir);

    const storage = new InMemoryImportStorage();
    const logs: string[] = [];
    const logger = { log: (msg: string) => logs.push(msg) };

    const run1 = await processDataLoadJob(
      {
        id: 'job-1',
        data: {
          jobId: 'job-1',
          companyId: 'greenkettle',
          filePath: fixturePath,
          performedBy: 'pratik.singh',
          referenceDate: '2026-12-15',
          reportDir,
        },
      },
      storage,
      logger,
    );

    expect(logs[0]).toContain('read 3214 data rows');
    expect(run1.report.summary.totalRows).toBe(3214);
    expect(
      run1.report.summary.loadedCount +
        run1.report.summary.correctedCount +
        run1.report.summary.skippedCount,
    ).toBe(3214);
    expect(run1.report.rows).toHaveLength(3214);
    expect(run1.report.summary.suppliersUpserted).toBe(6);

    const snapshotAfterRun1 = storage.getSnapshotCounts('greenkettle');
    expect(snapshotAfterRun1.suppliers).toBe(6);
    expect(snapshotAfterRun1.movements).toBe(run1.report.summary.movementsPosted);
    expect(snapshotAfterRun1.movements).toBeGreaterThan(0);

    const run2 = await processDataLoadJob(
      {
        id: 'job-2',
        data: {
          jobId: 'job-2',
          companyId: 'greenkettle',
          filePath: fixturePath,
          performedBy: 'pratik.singh',
          referenceDate: '2026-12-15',
          reportDir,
        },
      },
      storage,
      logger,
    );

    expect(run2.report.summary.totalRows).toBe(3214);
    expect(run2.report.summary.loadedCount).toBe(run1.report.summary.loadedCount);
    expect(run2.report.summary.correctedCount).toBe(run1.report.summary.correctedCount);
    expect(run2.report.summary.skippedCount).toBe(run1.report.summary.skippedCount);
    expect(run2.report.summary.suppliersUpserted).toBe(0);
    expect(run2.report.summary.itemsUpserted).toBe(0);
    expect(run2.report.summary.batchesUpserted).toBe(0);
    expect(run2.report.summary.movementsPosted).toBe(0);
    expect(run2.report.summary.movementsSkippedIdempotent).toBe(
      run1.report.summary.movementsPosted,
    );

    const snapshotAfterRun2 = storage.getSnapshotCounts('greenkettle');
    expect(snapshotAfterRun2).toEqual(snapshotAfterRun1);

    const csvContent = await fs.readFile(run2.csvPath!, 'utf8');
    const csvLines = csvContent.trimEnd().split('\n');
    expect(csvLines).toHaveLength(3215);
  });

  it('creates distinct file-scoped batches when loading two corrected files in sequence', async () => {
    const dir = await makeTempDir();
    const file1 = await writeTestWorkbook(path.join(dir, 'export-v1.xlsx'), [
      {
        itemNm: 'METFORMIN 500MG TAB 10S',
        barcd: '8901000000001',
        exp: '31-01-2028',
        cost: 50,
        qtyWh: 10,
      },
    ]);
    const file2 = await writeTestWorkbook(path.join(dir, 'export-v2-corrected.xlsx'), [
      {
        itemNm: 'METFORMIN 500MG TAB 10S',
        barcd: '8901000000001',
        exp: '30-06-2029',
        cost: 65,
        qtyWh: 7,
      },
    ]);

    const storage = new InMemoryImportStorage();

    const res1 = await runDataLoad(
      {
        jobId: 'seq-1',
        companyId: 'greenkettle',
        filePath: file1,
        performedBy: 'pratik.singh',
        referenceDate: '2026-12-15',
      },
      storage,
    );
    expect(res1.report.summary.itemsUpserted).toBe(1);
    expect(res1.report.summary.batchesUpserted).toBe(1);
    expect(res1.report.summary.movementsPosted).toBe(1);

    // Second file has the exact same item at row 1, but different file fingerprint / expiry / cost
    const res2 = await runDataLoad(
      {
        jobId: 'seq-2',
        companyId: 'greenkettle',
        filePath: file2,
        performedBy: 'pratik.singh',
        referenceDate: '2026-12-15',
      },
      storage,
    );
    expect(res2.report.summary.itemsUpserted).toBe(0);
    expect(res2.report.summary.batchesUpserted).toBe(1);
    expect(res2.report.summary.movementsPosted).toBe(1);

    const snapshot = storage.getSnapshotCounts('greenkettle');
    expect(snapshot.items).toBe(1);
    expect(snapshot.batches).toBe(2);
    expect(snapshot.movements).toBe(2);
    expect(snapshot.totalStockUnits).toBe(17);

    // Re-running file 2 remains 100% idempotent
    const res2Replay = await runDataLoad(
      {
        jobId: 'seq-2-replay',
        companyId: 'greenkettle',
        filePath: file2,
        performedBy: 'pratik.singh',
        referenceDate: '2026-12-15',
      },
      storage,
    );
    expect(res2Replay.report.summary.batchesUpserted).toBe(0);
    expect(res2Replay.report.summary.movementsPosted).toBe(0);
    expect(res2Replay.report.summary.movementsSkippedIdempotent).toBe(1);
    expect(storage.getSnapshotCounts('greenkettle').totalStockUnits).toBe(17);
  });

  it('commits nothing and records failed job status when report persistence fails', async () => {
    const dir = await makeTempDir();
    const filePath = await writeTestWorkbook(path.join(dir, 'atomic-fail.xlsx'), [
      { itemNm: 'AMOXICILLIN 500MG CAP 10S', barcd: '8903333333331', qtyWh: 25 },
    ]);

    const storage = new InMemoryImportStorage();
    vi.spyOn(storage, 'saveJobReport').mockRejectedValueOnce(new Error('DB report write failed'));

    await expect(
      runDataLoad(
        {
          jobId: 'atomic-fail-job',
          companyId: 'greenkettle',
          filePath,
          performedBy: 'pratik.singh',
          referenceDate: '2026-12-15',
        },
        storage,
      ),
    ).rejects.toThrow('DB report write failed');

    expect(storage.getSnapshotCounts('greenkettle')).toEqual({
      suppliers: 0,
      items: 0,
      batches: 0,
      movements: 0,
      totalStockUnits: 0,
    });
    expect(await storage.getJobReport('greenkettle', 'atomic-fail-job')).toBeNull();
    expect(await storage.getJobStatus('greenkettle', 'atomic-fail-job')).toMatchObject({
      jobId: 'atomic-fail-job',
      status: 'failed',
      errorMessage: 'DB report write failed',
    });
  });

  it('persists Prisma entities and job report in one single transaction and marks failure on rollback', async () => {
    const dir = await makeTempDir();
    const filePath = await writeTestWorkbook(path.join(dir, 'prisma-atomic.xlsx'), [
      { itemNm: 'AZITHROMYCIN 500MG TAB 5S', barcd: '8904444444441', qtyWh: 12 },
    ]);

    const txCalls: string[] = [];
    let shouldFailStaging = false;
    const upsertCalls: Array<{ status: string; errorMessage?: string | null }> = [];

    const mockTx = {
      $executeRaw: vi.fn(async () => {
        txCalls.push('advisory_lock');
        return 1;
      }),
      supplier: { createMany: vi.fn(async () => txCalls.push('supplier')) },
      item: { createMany: vi.fn(async () => txCalls.push('item')) },
      itemVariant: { createMany: vi.fn(async () => txCalls.push('itemVariant')) },
      itemSupplier: { createMany: vi.fn(async () => txCalls.push('itemSupplier')) },
      batch: { createMany: vi.fn(async () => txCalls.push('batch')) },
      stockMovement: { createMany: vi.fn(async () => txCalls.push('stockMovement')) },
      importJob: { upsert: vi.fn(async () => txCalls.push('importJob')) },
      importStagingRow: {
        deleteMany: vi.fn(async () => txCalls.push('deleteStaging')),
        createMany: vi.fn(async () => {
          if (shouldFailStaging) {
            throw new Error('staging insert constraint failed');
          }
          txCalls.push('createStaging');
        }),
      },
    };

    const mockPrisma = {
      site: {
        findMany: vi.fn(async () =>
          SITE_CODES.map((code, idx) => ({ id: `site-${idx}`, code })),
        ),
      },
      user: { findMany: vi.fn(async () => [{ id: 'pratik.singh' }]) },
      supplier: { findMany: vi.fn(async () => []) },
      item: { findMany: vi.fn(async () => []) },
      itemVariant: { findMany: vi.fn(async () => []) },
      itemSupplier: { findMany: vi.fn(async () => []) },
      batch: { findMany: vi.fn(async () => []) },
      stockMovement: { findMany: vi.fn(async () => []) },
      importJob: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        upsert: vi.fn(async (args: { create: { status: string; errorMessage?: string | null } }) => {
          upsertCalls.push({
            status: args.create.status,
            errorMessage: args.create.errorMessage,
          });
        }),
      },
      $transaction: vi.fn(async (fn: (tx: typeof mockTx) => Promise<void>) => fn(mockTx)),
    };

    const storage = new PrismaImportStorage(mockPrisma as never);

    // Successful run: exactly 1 transaction containing both entities and report tables
    await runDataLoad(
      {
        jobId: 'pg-atomic-ok',
        companyId: 'greenkettle',
        filePath,
        performedBy: 'pratik.singh',
        referenceDate: '2026-12-15',
      },
      storage,
    );

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    expect(txCalls).toEqual([
      'advisory_lock',
      'supplier',
      'item',
      'itemVariant',
      'itemSupplier',
      'batch',
      'stockMovement',
      'importJob',
      'deleteStaging',
      'createStaging',
    ]);

    // Failed report insert: transaction fails and markJobFailed records FAILED status
    shouldFailStaging = true;
    await expect(
      runDataLoad(
        {
          jobId: 'pg-atomic-fail',
          companyId: 'greenkettle',
          filePath,
          performedBy: 'pratik.singh',
          referenceDate: '2026-12-15',
        },
        storage,
      ),
    ).rejects.toThrow('staging insert constraint failed');

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
    expect(upsertCalls).toEqual([
      { status: 'FAILED', errorMessage: 'staging insert constraint failed' },
    ]);
  });

  it('serializes concurrent HTTP/direct imports for the same company without clobbering state', async () => {
    const dir = await makeTempDir();
    const fileA = await writeTestWorkbook(path.join(dir, 'concurrent-a.xlsx'), [
      { itemNm: 'CONCURRENT ITEM A TAB', barcd: '8905555555551', qtyWh: 11 },
      { itemNm: 'CONCURRENT ITEM SHARED TAB', barcd: '8905555555552', qtyWh: 4 },
    ]);
    const fileB = await writeTestWorkbook(path.join(dir, 'concurrent-b.xlsx'), [
      { itemNm: 'CONCURRENT ITEM B TAB', barcd: '8905555555553', qtyWh: 19 },
      { itemNm: 'CONCURRENT ITEM SHARED TAB', barcd: '8905555555552', qtyWh: 6 },
    ]);

    const storage = new InMemoryImportStorage();

    const [resA, resB] = await Promise.all([
      runDataLoad(
        {
          jobId: 'conc-a',
          companyId: 'greenkettle',
          filePath: fileA,
          performedBy: 'pratik.singh',
          referenceDate: '2026-12-15',
        },
        storage,
      ),
      runDataLoad(
        {
          jobId: 'conc-b',
          companyId: 'greenkettle',
          filePath: fileB,
          performedBy: 'pratik.singh',
          referenceDate: '2026-12-15',
        },
        storage,
      ),
    ]);

    expect(resA.report.summary.movementsPosted).toBe(2);
    expect(resB.report.summary.movementsPosted).toBe(2);
    expect(storage.getSnapshotCounts('greenkettle')).toEqual({
      suppliers: 1,
      items: 3,
      batches: 4,
      movements: 4,
      totalStockUnits: 40,
    });
    expect(await storage.getJobReport('greenkettle', 'conc-a')).not.toBeNull();
    expect(await storage.getJobReport('greenkettle', 'conc-b')).not.toBeNull();
  });
});

describe('HTTP API Auth, BullMQ Wiring & Validation', () => {
  const authSecret = 'test-auth-secret';

  it('requires authentication, enforces roles, wires BullMQ queue, validates inputs, and isolates companies', async () => {
    const dir = await makeTempDir();
    const reportDir = await makeTempDir('stockroom-http-reports-');
    const filePath = await writeTestWorkbook(path.join(dir, 'http-import.xlsx'), [
      { itemNm: 'LOSARTAN 50MG TAB 10S', barcd: '8906666666661', qtyWh: 9 },
    ]);

    const storage = new InMemoryImportStorage();
    await storage.saveJobReport({
      summary: {
        jobId: 'gk-job-99',
        companyId: 'greenkettle',
        fileName: 'http-import.xlsx',
        fileFingerprint: 'abc',
        referenceDate: '2026-12-15',
        totalRows: 0,
        loadedCount: 0,
        correctedCount: 0,
        skippedCount: 0,
        suppliersUpserted: 0,
        itemsUpserted: 0,
        batchesUpserted: 0,
        movementsPosted: 0,
        movementsSkippedIdempotent: 0,
      },
      rows: [],
    });

    const enqueued: Array<{ name: string; data: DataLoadJobPayload }> = [];
    const mockQueue = {
      add: vi.fn(async (name: string, data: DataLoadJobPayload) => {
        enqueued.push({ name, data });
        return { id: data.jobId };
      }),
    };

    const app = await createApp({
      storage,
      queue: mockQueue as never,
      authSecret,
      defaultFilePath: filePath,
      reportDir,
      enableDevPreviewAuth: false,
    });

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const managerToken = signAuthToken(
      { userId: 'pratik.singh', companyId: 'greenkettle', role: 'WAREHOUSE_MANAGER' },
      authSecret,
    );
    const pharmacistToken = signAuthToken(
      { userId: 'pharm.user', companyId: 'greenkettle', role: 'PHARMACIST' },
      authSecret,
    );
    const otherCompanyToken = signAuthToken(
      { userId: 'other-user', companyId: 'other-company', role: 'ADMIN' },
      authSecret,
    );

    try {
      // Unauthenticated requests are rejected
      expect((await fetch(`${baseUrl}/api/v1/imports`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/v1/imports/snapshot`)).status).toBe(401);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/imports`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(401);

      // Disallowed role is rejected with 403
      const forbiddenRes = await fetch(`${baseUrl}/api/v1/imports`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${pharmacistToken}`,
        },
        body: JSON.stringify({}),
      });
      expect(forbiddenRes.status).toBe(403);

      // Invalid referenceDate returns 400
      const badDateRes = await fetch(`${baseUrl}/api/v1/imports`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${managerToken}`,
        },
        body: JSON.stringify({ referenceDate: '2026-02-29' }),
      });
      expect(badDateRes.status).toBe(400);

      // Invalid duplicateBarcodePolicy returns 400
      const badPolicyRes = await fetch(`${baseUrl}/api/v1/imports`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${managerToken}`,
        },
        body: JSON.stringify({ duplicateBarcodePolicy: 'ignore' }),
      });
      expect(badPolicyRes.status).toBe(400);

      // Valid POST with queue wired returns 202 and enqueues BullMQ job
      const queuedRes = await fetch(`${baseUrl}/api/v1/imports`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${managerToken}`,
        },
        body: JSON.stringify({
          jobId: 'queued-job-1',
          referenceDate: '2026-12-15',
          duplicateBarcodePolicy: 'reject',
        }),
      });
      expect(queuedRes.status).toBe(202);
      const queuedBody = await queuedRes.json();
      expect(queuedBody).toMatchObject({
        jobId: 'queued-job-1',
        status: 'queued',
        statusUrl: '/api/v1/imports/queued-job-1',
        reportUrl: '/api/v1/imports/queued-job-1/report',
      });
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0].data).toMatchObject({
        jobId: 'queued-job-1',
        companyId: 'greenkettle',
        performedBy: 'pratik.singh',
        referenceDate: '2026-12-15',
        duplicateBarcodePolicy: 'reject',
      });

      // Job status endpoint returns queued, and report endpoint returns 409 while still queued
      const statusRes = await fetch(`${baseUrl}/api/v1/imports/queued-job-1`, {
        headers: { Authorization: `Bearer ${managerToken}` },
      });
      expect(statusRes.status).toBe(200);
      expect((await statusRes.json()).status).toBe('queued');

      const pendingReportRes = await fetch(`${baseUrl}/api/v1/imports/queued-job-1/report`, {
        headers: { Authorization: `Bearer ${managerToken}` },
      });
      expect(pendingReportRes.status).toBe(409);

      // Company isolation: another company gets 404 for greenkettle's job
      const isolatedRes = await fetch(`${baseUrl}/api/v1/imports/gk-job-99/report`, {
        headers: { Authorization: `Bearer ${otherCompanyToken}` },
      });
      expect(isolatedRes.status).toBe(404);
      expect((await isolatedRes.json()).error).toBe('Not found');

      // Health endpoint reports bullmq mode & bearer auth
      const healthRes = await fetch(`${baseUrl}/api/v1/health`);
      expect(await healthRes.json()).toMatchObject({
        status: 'ok',
        queueMode: 'bullmq',
        authMode: 'bearer',
      });
    } finally {
      server.close();
      await (app.locals.close as (() => Promise<void>) | undefined)?.();
    }
  });

  it('supports explicit synchronous mode when queue is null and refuses dev preview auth in production', async () => {
    const dir = await makeTempDir();
    const reportDir = await makeTempDir('stockroom-sync-reports-');
    const filePath = await writeTestWorkbook(path.join(dir, 'sync-import.xlsx'), [
      { itemNm: 'OMEPRAZOLE 20MG CAP 15S', barcd: '8907777777771', qtyWh: 14 },
    ]);

    const storage = new InMemoryImportStorage();
    const app = await createApp({
      storage,
      queue: null,
      authSecret,
      defaultFilePath: filePath,
      reportDir,
      enableDevPreviewAuth: false,
    });

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const token = signAuthToken(
      { userId: 'pratik.singh', companyId: 'greenkettle', role: 'WAREHOUSE_MANAGER' },
      authSecret,
    );

    try {
      const res = await fetch(`${baseUrl}/api/v1/imports`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ jobId: 'sync-job-1', referenceDate: '2026-12-15' }),
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.status).toBe('completed');
      expect(body.summary.movementsPosted).toBe(1);

      const snapshotRes = await fetch(`${baseUrl}/api/v1/imports/snapshot`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(snapshotRes.status).toBe(200);
      expect(await snapshotRes.json()).toMatchObject({
        items: 1,
        batches: 1,
        movements: 1,
        totalStockUnits: 14,
      });
    } finally {
      server.close();
      await (app.locals.close as (() => Promise<void>) | undefined)?.();
    }

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(
        createApp({
          storage,
          queue: null,
          enableDevPreviewAuth: true,
        }),
      ).rejects.toThrow(/ENABLE_DEV_PREVIEW_AUTH cannot be enabled in production/);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
