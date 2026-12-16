import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { describe, expect, it } from 'vitest';
import { processDataLoadJob } from '../src/modules/data-loader/importWorker';
import { InMemoryImportStorage } from '../src/modules/data-loader/inMemoryStorage';
import {
  canonicalizeManufacturer,
  canonicalizeSupplier,
  normalizeRow,
  normalizeSchedule,
  parseExpiryDate,
  parsePack,
} from '../src/modules/data-loader/normalizer';
import { createDataLoaderRouter } from '../src/modules/data-loader/router';
import { RawImportRow } from '../src/modules/data-loader/types';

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
      isoDate: '2028-02-29', // 2028 is a leap year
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
    // Ambiguous/unknown packs return null instead of guessing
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
    await storage.ensureItem('greenkettle', {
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
      storage.ensureItem('greenkettle', {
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

describe('BullMQ Data Loader End-to-End Idempotency on GK_ITEM_EXPORT_19NOV.xlsx', () => {
  const clientFilePath = path.resolve(__dirname, '../../data/GK_ITEM_EXPORT_19NOV.xlsx');

  it('loads all 3,214 rows, generates a 3,214-row report, and is 100% idempotent when run twice', async () => {
    const exists = await fs
      .access(clientFilePath)
      .then(() => true)
      .catch(() => false);
    if (!exists) {
      return;
    }

    const tempReportDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stockroom-loader-'));
    const storage = new InMemoryImportStorage();
    const logs: string[] = [];
    const logger = { log: (msg: string) => logs.push(msg) };

    const run1 = await processDataLoadJob(
      {
        id: 'job-1',
        data: {
          jobId: 'job-1',
          companyId: 'greenkettle',
          filePath: clientFilePath,
          performedBy: 'pratik.singh',
          referenceDate: '2026-12-15',
          reportDir: tempReportDir,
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

    // Run a second time on the exact same file & company
    const run2 = await processDataLoadJob(
      {
        id: 'job-2',
        data: {
          jobId: 'job-2',
          companyId: 'greenkettle',
          filePath: clientFilePath,
          performedBy: 'pratik.singh',
          referenceDate: '2026-12-15',
          reportDir: tempReportDir,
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
    expect(csvLines).toHaveLength(3215); // 1 header + 3214 data rows

    await fs.rm(tempReportDir, { recursive: true, force: true });
  });

  it('enforces company isolation by returning 404 for another company report', async () => {
    const storage = new InMemoryImportStorage();
    await storage.saveJobReport({
      summary: {
        jobId: 'gk-job-99',
        companyId: 'greenkettle',
        fileName: 'GK_ITEM_EXPORT_19NOV.xlsx',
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

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as express.Request & { auth?: { userId: string; companyId: string; role: string } }).auth = {
        userId: 'other-user',
        companyId: 'other-company',
        role: 'ADMIN',
      };
      next();
    });
    app.use(
      '/api/v1/imports',
      createDataLoaderRouter({
        storage,
        defaultFilePath: clientFilePath,
        reportDir: os.tmpdir(),
      }),
    );

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/v1/imports/gk-job-99/report`);
      expect(resp.status).toBe(404);
      const body = await resp.json();
      expect(body.error).toBe('Not found');
    } finally {
      server.close();
    }
  });
});
