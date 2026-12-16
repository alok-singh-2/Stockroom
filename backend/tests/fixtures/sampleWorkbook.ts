import path from 'node:path';
import ExcelJS from 'exceljs';
import { EXPECTED_HEADERS } from '../../src/modules/data-loader/excelReader';

export interface SimpleWorkbookRowInput {
  itemNm: string;
  genNm?: string;
  mfr?: string;
  barcd?: string;
  pk?: string;
  sch?: string;
  exp?: string;
  qtyS01?: number | string;
  qtyS02?: number | string;
  qtyS03?: number | string;
  qtyS04?: number | string;
  qtyS05?: number | string;
  qtyS06?: number | string;
  qtyWh?: number | string;
  cost?: number | string;
  supp?: string;
}

export async function writeTestWorkbook(
  filePath: string,
  rows: readonly SimpleWorkbookRowInput[],
): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('ITEMS');
  sheet.addRow([...EXPECTED_HEADERS]);

  for (const r of rows) {
    sheet.addRow([
      r.itemNm,
      r.genNm ?? 'Generic Drug',
      r.mfr ?? 'Aaravya Pharma',
      r.barcd ?? '',
      r.pk ?? 'Strip of 10',
      r.sch ?? '',
      r.exp ?? '31-12-2028',
      r.qtyS01 ?? 0,
      r.qtyS02 ?? 0,
      r.qtyS03 ?? 0,
      r.qtyS04 ?? 0,
      r.qtyS05 ?? 0,
      r.qtyS06 ?? 0,
      r.qtyWh ?? 10,
      r.cost ?? 100,
      r.supp ?? 'Om Distributors',
    ]);
  }

  await workbook.xlsx.writeFile(filePath);
  return filePath;
}

const SUPPLIERS = [
  'Balaji Surgicals',
  'NPD',
  'OM DISTR',
  'PDH',
  'S.S.Medical Ag.',
  'Trimurti Medicos',
];

const MANUFACTURERS = [
  'Aaravya Pharma',
  'N.Star H/C',
  'O.V.Pharma',
  'Narmada Formulations',
  'KESTREL LS',
  'Medwin Labs.',
];

/**
 * Generates a deterministic 3,214-row `.xlsx` workbook mirroring the messy patterns
 * of the client legacy export so end-to-end tests never skip when private data/ is absent.
 */
export async function generate3214RowFixtureWorkbook(dir: string): Promise<string> {
  const rows: SimpleWorkbookRowInput[] = [];

  for (let i = 1; i <= 3214; i++) {
    const supp = SUPPLIERS[(i - 1) % SUPPLIERS.length];
    const mfr = MANUFACTURERS[(i - 1) % MANUFACTURERS.length];
    const baseBarcode = `89012345${String(10000 + i).padStart(5, '0')}`;

    let barcd = baseBarcode;
    let pk = 'Strip of 10';
    let exp = '31-12-2028';
    let qtyS01: number | string = (i % 5) + 1;
    let qtyWh: number | string = (i % 10) + 2;
    let cost: number | string = 120.5;
    let sch = i % 4 === 0 ? 'H' : '';
    let genNm = `Generic Compound ${i}`;

    if (i % 50 === 0) {
      // Negative stock -> skipped
      qtyS01 = -2;
    } else if (i % 45 === 0) {
      // Past expiry -> skipped
      exp = '01/25';
    } else if (i % 40 === 0) {
      // Unparseable pack -> skipped
      pk = 'BOX';
    } else if (i % 35 === 0) {
      // Decimal qty -> skipped
      qtyS01 = 1.5;
    } else if (i % 20 === 0) {
      // Scientific notation corrupted barcode -> corrected
      barcd = '8901230000000';
    } else if (i % 15 === 0) {
      // MM/YY expiry -> expanded & corrected
      exp = '02/28';
    } else if (i % 12 === 0) {
      // Zero cost & blank generic -> corrected
      cost = 0;
      genNm = '';
    } else if (i === 101 || i === 102) {
      // Duplicate barcode pair -> corrected under default 'clear' policy
      barcd = '8909999999999';
    }

    rows.push({
      itemNm: `MEDICINE ${i} TAB 10S`,
      genNm,
      mfr,
      barcd,
      pk,
      sch,
      exp,
      qtyS01,
      qtyWh,
      cost,
      supp,
    });
  }

  return writeTestWorkbook(path.join(dir, 'fixture_3214_export.xlsx'), rows);
}
