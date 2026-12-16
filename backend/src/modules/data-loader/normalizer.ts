import {
  DuplicateBarcodePolicy,
  NormalizedRowResult,
  ParsedPack,
  RawImportRow,
  RowOutcome,
  SITE_CODES,
  ScheduleClassification,
  SiteCode,
} from './types';

/**
 * Validates that a date string is strictly ISO `YYYY-MM-DD` and represents a real calendar date.
 */
export function isValidIsoDate(value: string): boolean {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Parses and strictly validates an ISO `YYYY-MM-DD` date string, throwing on invalid input.
 */
export function parseStrictIsoDate(value: string, fieldName = 'referenceDate'): string {
  const trimmed = value.trim();
  if (!isValidIsoDate(trimmed)) {
    throw new Error(`Invalid ${fieldName} "${value}": expected a valid ISO date YYYY-MM-DD`);
  }
  return trimmed;
}

const SUPPLIER_ALIAS_MAP: Record<string, string> = {
  'BALAJI SURG': 'Balaji Surgicals',
  'BALAJI SURGICALS': 'Balaji Surgicals',
  'BALAJI SURGICAL & PHARMA': 'Balaji Surgicals',
  'NASHIK PHARMA DIST': 'Nashik Pharma Distributors',
  NPD: 'Nashik Pharma Distributors',
  'NASHIK PHARMA DISTRIBUTORS': 'Nashik Pharma Distributors',
  'NSK PHARMA DISTRIBUTORS': 'Nashik Pharma Distributors',
  'OM DISTR': 'Om Distributors',
  'OM DISTRIBUTORS': 'Om Distributors',
  'OM DIST.': 'Om Distributors',
  'PANCHAVATI DRUG HOUSE': 'Panchavati Drug House',
  'PANCHVATI DRUG HOUSE': 'Panchavati Drug House',
  PDH: 'Panchavati Drug House',
  'S.S.MEDICAL AG.': 'Shree Sai Medical Agencies',
  'SHREE SAI MED AGENCY': 'Shree Sai Medical Agencies',
  'SHREE SAI MEDICAL AGENCIES': 'Shree Sai Medical Agencies',
  'SRI SAI MEDICAL': 'Shree Sai Medical Agencies',
  'TRIMURTI MEDICO': 'Trimurti Medicos',
  'TRIMURTHI MEDICO': 'Trimurti Medicos',
  'TRIMURTI MEDICOS': 'Trimurti Medicos',
};

const MANUFACTURER_ALIAS_MAP: Record<string, string> = {
  'AARAVYA PH.': 'Aaravya Pharma',
  AARAVYA: 'Aaravya Pharma',
  'AARAVYA PHARMA': 'Aaravya Pharma',
  'AMBIKA PHARMA': 'Ambika Pharmaceuticals',
  'AMBIKA PH.': 'Ambika Pharmaceuticals',
  'AMBIKA PHARMACEUTICALS': 'Ambika Pharmaceuticals',
  'DECCAN BIO': 'Deccan Biocare',
  DECCAN: 'Deccan Biocare',
  'DECCAN BIOCARE': 'Deccan Biocare',
  GODAVARI: 'Godavari Drugs & Chemicals',
  'GODAVARI DRUGS': 'Godavari Drugs & Chemicals',
  'GODAVARI DRUGS & CH.': 'Godavari Drugs & Chemicals',
  'KESTREL LS': 'Kestrel Lifesciences',
  KESTREL: 'Kestrel Lifesciences',
  'KESTREL LIFESCIENCES': 'Kestrel Lifesciences',
  'LOTUS BIO': 'Lotus Biogenics Ltd',
  'LOTUS BIOGENICS': 'Lotus Biogenics Ltd',
  'LOTUS BIOGENICS LTD': 'Lotus Biogenics Ltd',
  MEDWIN: 'Medwin Laboratories',
  'MEDWIN LABORATORIES': 'Medwin Laboratories',
  'MEDWIN LABS.': 'Medwin Laboratories',
  'N.STAR H/C': 'Northstar Healthcare',
  NORTHSTAR: 'Northstar Healthcare',
  'NORTHSTAR HEALTHCARE': 'Northstar Healthcare',
  NARMADA: 'Narmada Formulations',
  'NARMADA FORM.': 'Narmada Formulations',
  'NARMADA FORMULATIONS': 'Narmada Formulations',
  'O.V.PHARMA': 'Orchid Valley Pharma',
  'ORCHID VALLEY': 'Orchid Valley Pharma',
  'ORCHID VALLEY PHARMA': 'Orchid Valley Pharma',
  PINNACLE: 'Pinnacle Meditech',
  'PINNACLE MEDI': 'Pinnacle Meditech',
  'PINNACLE MEDITECH': 'Pinnacle Meditech',
  SAHYADRI: 'Sahyadri Remedies',
  'SAHYADRI REM.': 'Sahyadri Remedies',
  'SAHYADRI REMEDIES': 'Sahyadri Remedies',
  SARVODAYA: 'Sarvodaya Healthcare',
  'SARVODAYA H.C.': 'Sarvodaya Healthcare',
  'SARVODAYA HEALTHCARE': 'Sarvodaya Healthcare',
  'TRIDENT REM': 'Trident Remedies',
  TRIDENT: 'Trident Remedies',
  'TRIDENT REMEDIES': 'Trident Remedies',
  VISTARA: 'Vistara Formulations',
  'VISTARA FORM.': 'Vistara Formulations',
  'VISTARA FORMULATIONS': 'Vistara Formulations',
  ZENOVA: 'Zenova Healthcare',
  'ZENOVA H.C.': 'Zenova Healthcare',
  'ZENOVA HEALTHCARE': 'Zenova Healthcare',
};

const MONTH_MAP: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

export function canonicalizeSupplier(raw: string): { canonical: string; corrected: boolean } {
  const trimmed = raw.trim();
  const mapped = SUPPLIER_ALIAS_MAP[trimmed.toUpperCase()];
  if (mapped) {
    return { canonical: mapped, corrected: mapped !== trimmed };
  }
  return { canonical: trimmed, corrected: false };
}

export function canonicalizeManufacturer(raw: string): { canonical: string; corrected: boolean } {
  const trimmed = raw.trim();
  const mapped = MANUFACTURER_ALIAS_MAP[trimmed.toUpperCase()];
  if (mapped) {
    return { canonical: mapped, corrected: mapped !== trimmed };
  }
  return { canonical: trimmed, corrected: false };
}

function inferUnitFromName(itemNm: string, fallback: string): string {
  const upper = itemNm.toUpperCase();
  if (upper.includes('CAP')) return 'CAPSULE';
  if (upper.includes('TAB')) return 'TABLET';
  if (upper.includes('INJ')) return 'AMPOULE';
  if (upper.includes('SYP') || upper.includes('SUSP') || upper.includes('LIQ') || upper.includes('MOUTHWASH')) {
    return 'BOTTLE';
  }
  if (upper.includes('DROPS')) return 'BOTTLE';
  if (upper.includes('CREAM') || upper.includes('OINT') || upper.includes('GEL')) return 'TUBE';
  if (upper.includes('INHALER')) return 'INHALER';
  if (upper.includes('SACHET') || upper.includes('POWDER')) return 'SACHET';
  if (upper.includes('SHAMPOO') || upper.includes('LOTION') || upper.includes('SOLN')) return 'BOTTLE';
  return fallback;
}

export function parsePack(rawPk: string, itemNm: string): ParsedPack | null {
  const trimmed = rawPk.trim();
  if (!trimmed) {
    return null;
  }

  const upper = trimmed.toUpperCase().replace(/\s+/g, ' ');

  // Strip / multi-unit patterns: "STRIP OF 10", "1x15", "10S", "10 TAB", "10 CAP"
  const stripMatch = upper.match(/^STRIP OF (\d+)$/);
  if (stripMatch) {
    const count = Number(stripMatch[1]);
    return {
      raw: trimmed,
      packLabel: `Strip of ${count}`,
      unitsPerPack: count,
      baseUnit: inferUnitFromName(itemNm, 'TABLET'),
      corrected: false,
    };
  }

  const xCountMatch = upper.match(/^1\s*X\s*(\d+)$/);
  if (xCountMatch) {
    const count = Number(xCountMatch[1]);
    return {
      raw: trimmed,
      packLabel: count === 1 ? 'Single Unit' : `Pack of ${count}`,
      unitsPerPack: count,
      baseUnit: inferUnitFromName(itemNm, 'UNIT'),
      corrected: true,
    };
  }

  const countSuffixMatch = upper.match(/^(\d+)\s*(S|TAB|CAP|AMP)$/);
  if (countSuffixMatch) {
    const count = Number(countSuffixMatch[1]);
    const suffix = countSuffixMatch[2];
    let baseUnit = inferUnitFromName(itemNm, 'UNIT');
    if (suffix === 'TAB') baseUnit = 'TABLET';
    else if (suffix === 'CAP') baseUnit = 'CAPSULE';
    else if (suffix === 'AMP') baseUnit = 'AMPOULE';

    const label = suffix === 'AMP' ? `Pack of ${count} Ampoules` : `Strip of ${count}`;
    return {
      raw: trimmed,
      packLabel: label,
      unitsPerPack: count,
      baseUnit,
      corrected: suffix === 'S',
    };
  }

  // Multi-pack liquid/injection: "5 x 2ML", "5 x 10ML"
  const multiVolMatch = upper.match(/^(\d+)\s*X\s*([\d.]+)\s*(ML|G|MG|MDI)$/);
  if (multiVolMatch) {
    const count = Number(multiVolMatch[1]);
    const measure = `${multiVolMatch[2]}${multiVolMatch[3].toLowerCase()}`;
    const baseUnit = inferUnitFromName(itemNm, 'AMPOULE');
    const packLabel = count === 1 ? `${measure} Pack` : `${count} x ${measure}`;
    return {
      raw: trimmed,
      packLabel,
      unitsPerPack: count,
      baseUnit,
      corrected: false,
    };
  }

  // Single-unit container or measure: "BOTTLE", "VIAL", "TUBE", "SACHET", "1 NO", "100ML", "200mdi", "21.8G"
  if (['BOTTLE', 'VIAL', 'TUBE', 'SACHET', '1 NO'].includes(upper)) {
    const baseUnit = upper === '1 NO' ? inferUnitFromName(itemNm, 'UNIT') : upper;
    const packLabel = upper === '1 NO' ? baseUnit : upper[0] + upper.slice(1).toLowerCase();
    return {
      raw: trimmed,
      packLabel,
      unitsPerPack: 1,
      baseUnit,
      corrected: upper === '1 NO',
    };
  }

  const singleMeasureMatch = upper.match(/^([\d.]+)\s*(ML|G|MG|MDI)$/);
  if (singleMeasureMatch) {
    const baseUnit = inferUnitFromName(itemNm, singleMeasureMatch[2] === 'MDI' ? 'INHALER' : 'UNIT');
    const canonicalMeasure = `${singleMeasureMatch[1]}${singleMeasureMatch[2].toLowerCase()}`;
    return {
      raw: trimmed,
      packLabel: canonicalMeasure,
      unitsPerPack: 1,
      baseUnit,
      corrected: false,
    };
  }

  return null;
}

export function parseExpiryDate(rawExp: string): {
  isoDate: string | null;
  corrected: boolean;
  reason?: string;
} {
  const trimmed = rawExp.trim();
  if (!trimmed) {
    return { isoDate: null, corrected: false, reason: 'BLANK_EXPIRY' };
  }

  // DD-MM-YYYY (exact date)
  const ddmmyyyy = trimmed.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (ddmmyyyy) {
    const day = Number(ddmmyyyy[1]);
    const month = Number(ddmmyyyy[2]);
    const year = Number(ddmmyyyy[3]);
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (
      dt.getUTCFullYear() === year &&
      dt.getUTCMonth() === month - 1 &&
      dt.getUTCDate() === day
    ) {
      return {
        isoDate: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        corrected: false,
      };
    }
    return { isoDate: null, corrected: false, reason: `INVALID_EXPIRY_DATE:${trimmed}` };
  }

  // MM/YY -> last calendar day of that month (BRD Rule 2)
  const mmyy = trimmed.match(/^(\d{2})\/(\d{2})$/);
  if (mmyy) {
    const month = Number(mmyy[1]);
    const year = 2000 + Number(mmyy[2]);
    if (month < 1 || month > 12) {
      return { isoDate: null, corrected: false, reason: `INVALID_EXPIRY_MONTH:${trimmed}` };
    }
    const lastDay = new Date(Date.UTC(year, month, 0));
    return {
      isoDate: lastDay.toISOString().slice(0, 10),
      corrected: true,
    };
  }

  // Mon-YYYY -> last calendar day of that month (BRD Rule 2)
  const monYyyy = trimmed.match(/^([A-Za-z]{3})-(\d{4})$/);
  if (monYyyy) {
    const month = MONTH_MAP[monYyyy[1].toUpperCase()];
    const year = Number(monYyyy[2]);
    if (!month) {
      return { isoDate: null, corrected: false, reason: `INVALID_EXPIRY_MONTH:${trimmed}` };
    }
    const lastDay = new Date(Date.UTC(year, month, 0));
    return {
      isoDate: lastDay.toISOString().slice(0, 10),
      corrected: true,
    };
  }

  return { isoDate: null, corrected: false, reason: `UNPARSEABLE_EXPIRY:${trimmed}` };
}

export function normalizeSchedule(rawSch: string): {
  schedule: ScheduleClassification;
  corrected: boolean;
} {
  const trimmed = rawSch.trim();
  if (!trimmed) {
    return { schedule: 'NONE', corrected: false };
  }
  const upper = trimmed.toUpperCase();
  // BRD: Do NOT classify any item as H1 until Dr. Deshpande's confirmed list arrives.
  if (upper === 'H' || upper === 'SCH-H' || upper === 'Y') {
    return {
      schedule: 'SCHEDULE_H',
      corrected: trimmed !== 'H',
    };
  }
  return { schedule: 'NONE', corrected: true };
}

export function normalizeRow(
  row: RawImportRow,
  duplicateBarcodes: ReadonlySet<string>,
  referenceDateIso: string,
  duplicateBarcodePolicy: DuplicateBarcodePolicy = 'clear',
): NormalizedRowResult {
  const validReferenceDate = parseStrictIsoDate(referenceDateIso);
  const corrections: string[] = [];
  const reasons: string[] = [];

  const itemName = row.itemNm.trim();
  if (!itemName) {
    reasons.push('BLANK_ITEM_NAME');
  }

  const genericTrimmed = row.genNm.trim();
  const genericName = genericTrimmed ? genericTrimmed : null;
  if (!genericName) {
    corrections.push('BLANK_GENERIC_NAME');
  }

  const supplierResult = canonicalizeSupplier(row.supp);
  if (supplierResult.corrected) {
    corrections.push(`SUPPLIER_NORMALIZED:${row.supp}->${supplierResult.canonical}`);
  }

  const mfrResult = canonicalizeManufacturer(row.mfr);
  if (mfrResult.corrected) {
    corrections.push(`MFR_NORMALIZED:${row.mfr}->${mfrResult.canonical}`);
  }

  // Barcode handling
  let barcode: string | null = row.barcd.trim() || null;
  let barcodeWarning: string | null = null;
  if (!barcode) {
    corrections.push('BLANK_BARCODE');
  } else if (row.barcdWasScientific || barcode === '8901230000000') {
    barcodeWarning = `CORRUPTED_SCIENTIFIC_BARCODE:${barcode}`;
    corrections.push(barcodeWarning);
    barcode = null;
  } else if (duplicateBarcodes.has(barcode)) {
    if (duplicateBarcodePolicy === 'reject') {
      barcodeWarning = `DUPLICATE_BARCODE_REJECTED:${barcode}`;
      reasons.push(barcodeWarning);
      barcode = null;
    } else {
      barcodeWarning = `DUPLICATE_BARCODE_CLEARED:${barcode}`;
      corrections.push(barcodeWarning);
      barcode = null;
    }
  }

  // Pack parsing
  const pack = parsePack(row.pk, itemName);
  if (!pack) {
    reasons.push(`UNPARSEABLE_PACK:${row.pk || '<blank>'}`);
  } else if (pack.corrected) {
    corrections.push(`PACK_NORMALIZED:${row.pk}->${pack.packLabel}`);
  }

  // Schedule normalization (never marks H1)
  const schResult = normalizeSchedule(row.sch);
  if (schResult.corrected) {
    corrections.push(`SCHEDULE_NORMALIZED:${row.sch}->${schResult.schedule}`);
  }

  // Expiry parsing & past-expiry check
  const expResult = parseExpiryDate(row.exp);
  if (!expResult.isoDate) {
    reasons.push(expResult.reason ?? 'INVALID_EXPIRY');
  } else {
    if (expResult.corrected) {
      corrections.push(`EXPIRY_EXPANDED:${row.exp}->${expResult.isoDate}`);
    }
    if (expResult.isoDate < validReferenceDate) {
      reasons.push(`PAST_EXPIRY:${expResult.isoDate}`);
    }
  }

  // Quantities validation across S01..S06, WH
  const siteBaseQuantities = {} as Record<SiteCode, number>;
  for (const site of SITE_CODES) {
    const rawText = row.quantitiesRaw[site];
    const num = row.quantitiesNum[site];
    if (num === null) {
      reasons.push(`INVALID_QTY_${site}:${rawText || '<blank>'}`);
      siteBaseQuantities[site] = 0;
      continue;
    }
    if (num < 0) {
      reasons.push(`NEGATIVE_STOCK_${site}:${num}`);
      siteBaseQuantities[site] = 0;
      continue;
    }
    if (!Number.isInteger(num)) {
      reasons.push(`DECIMAL_STOCK_${site}:${num}`);
      siteBaseQuantities[site] = 0;
      continue;
    }
    siteBaseQuantities[site] = num;
  }

  // Cost validation (zero or blank -> null + flagged correction, never guessed)
  let costPerPack: number | null = null;
  let costPerBaseUnit: number | null = null;
  if (row.costNum === null || row.costNum <= 0) {
    corrections.push(`MISSING_OR_ZERO_COST:${row.costRaw || '<blank>'}`);
  } else {
    costPerPack = Math.round(row.costNum * 100) / 100;
    const units = pack?.unitsPerPack ?? 1;
    costPerBaseUnit = Math.round((costPerPack / units) * 10000) / 10000;
  }

  let outcome: RowOutcome;
  if (reasons.length > 0) {
    outcome = 'skipped';
  } else if (corrections.length > 0) {
    outcome = 'corrected';
  } else {
    outcome = 'loaded';
  }

  return {
    rowNumber: row.rowNumber,
    excelRowNumber: row.excelRowNumber,
    fingerprint: row.fingerprint,
    outcome,
    itemName,
    genericName,
    canonicalManufacturer: mfrResult.canonical,
    canonicalSupplier: supplierResult.canonical,
    barcode,
    barcodeWarning,
    pack,
    schedule: schResult.schedule,
    expiryDate: expResult.isoDate,
    costPerPack,
    costPerBaseUnit,
    siteBaseQuantities,
    corrections,
    reasons,
  };
}
