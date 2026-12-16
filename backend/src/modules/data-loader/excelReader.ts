import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import ExcelJS from 'exceljs';
import { ParsedExcelWorkbook, RawImportRow, SITE_CODES, SiteCode } from './types';

export const EXPECTED_HEADERS = [
  'ITEM_NM',
  'GEN_NM',
  'MFR',
  'BARCD',
  'PK',
  'SCH',
  'EXP',
  'QTY_S01',
  'QTY_S02',
  'QTY_S03',
  'QTY_S04',
  'QTY_S05',
  'QTY_S06',
  'QTY_WH',
  'COST',
  'SUPP',
] as const;

function formatCellText(cell: ExcelJS.Cell): string {
  const val = cell.value;
  if (val === null || val === undefined) {
    return '';
  }
  if (val instanceof Date) {
    const dd = String(val.getUTCDate()).padStart(2, '0');
    const mm = String(val.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = val.getUTCFullYear();
    return `${dd}-${mm}-${yyyy}`;
  }
  return String(cell.text ?? val).trim();
}

function parseNumericCell(cell: ExcelJS.Cell, text: string): number | null {
  if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
    return cell.value;
  }
  if (!text) {
    return null;
  }
  const parsed = Number(text.replace(/,/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

export async function readClientImportFile(filePath: string): Promise<ParsedExcelWorkbook> {
  const fileBuffer = await fs.readFile(filePath);
  const fileFingerprint = crypto.createHash('sha256').update(fileBuffer).digest('hex');

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(fileBuffer as unknown as ArrayBuffer);

  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw new Error(`No worksheet found in import file: ${filePath}`);
  }

  const headerRow = worksheet.getRow(1);
  const headers: string[] = [];
  const colIndexByName = new Map<string, number>();

  headerRow.eachCell((cell, colNumber) => {
    const name = formatCellText(cell);
    headers.push(name);
    colIndexByName.set(name, colNumber);
  });

  for (const required of EXPECTED_HEADERS) {
    if (!colIndexByName.has(required)) {
      throw new Error(`Missing required column "${required}" in ${filePath}`);
    }
  }

  const rows: RawImportRow[] = [];
  let dataRowNumber = 0;

  for (let excelRowNumber = 2; excelRowNumber <= worksheet.rowCount; excelRowNumber++) {
    const row = worksheet.getRow(excelRowNumber);
    if (!row.hasValues) {
      continue;
    }

    dataRowNumber++;
    const getText = (col: string): string => {
      const idx = colIndexByName.get(col)!;
      return formatCellText(row.getCell(idx));
    };
    const getCell = (col: string): ExcelJS.Cell => row.getCell(colIndexByName.get(col)!);

    const barcdCell = getCell('BARCD');
    const barcdText = formatCellText(barcdCell);
    const barcdWasScientific =
      /e\+/i.test(barcdText) ||
      (typeof barcdCell.numFmt === 'string' && /e\+/i.test(barcdCell.numFmt)) ||
      barcdText === '8901230000000';

    const quantitiesRaw = {} as Record<SiteCode, string>;
    const quantitiesNum = {} as Record<SiteCode, number | null>;
    for (const site of SITE_CODES) {
      const colName = `QTY_${site}`;
      const cell = getCell(colName);
      const txt = formatCellText(cell);
      quantitiesRaw[site] = txt;
      quantitiesNum[site] = parseNumericCell(cell, txt);
    }

    const costCell = getCell('COST');
    const costRaw = formatCellText(costCell);
    const costNum = parseNumericCell(costCell, costRaw);

    const rawValues = {
      itemNm: getText('ITEM_NM'),
      genNm: getText('GEN_NM'),
      mfr: getText('MFR'),
      barcd: barcdText,
      pk: getText('PK'),
      sch: getText('SCH'),
      exp: getText('EXP'),
      quantitiesRaw,
      costRaw,
      supp: getText('SUPP'),
    };

    const fingerprint = crypto
      .createHash('sha256')
      .update(JSON.stringify({ dataRowNumber, ...rawValues }))
      .digest('hex');

    rows.push({
      rowNumber: dataRowNumber,
      excelRowNumber,
      ...rawValues,
      barcdWasScientific,
      quantitiesNum,
      costNum,
      fingerprint,
    });
  }

  return {
    sheetName: worksheet.name,
    headers,
    fileFingerprint,
    rows,
  };
}
