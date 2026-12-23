import { parseExpiryDate, parseStrictIsoDate } from '../data-loader/normalizer';
import { DomainError } from '../inventory/types';

/**
 * Parses a receiving expiry date. Supports ISO YYYY-MM-DD, DD-MM-YYYY, MM/YY,
 * and Mon-YYYY, normalizing month-only formats to the last calendar day per BRD Rule 2.
 */
export function parseReceiptExpiryDate(rawExpiry: unknown): string {
  if (typeof rawExpiry !== 'string' || !rawExpiry.trim()) {
    throw new DomainError(400, 'expiryDate is compulsory for every received line', 'MISSING_EXPIRY');
  }

  const trimmed = rawExpiry.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    try {
      return parseStrictIsoDate(trimmed);
    } catch (err) {
      throw new DomainError(400, (err as Error).message, 'INVALID_EXPIRY');
    }
  }

  const parsed = parseExpiryDate(trimmed);
  if (!parsed.isoDate) {
    throw new DomainError(
      400,
      `Invalid expiryDate "${trimmed}". Use YYYY-MM-DD, DD-MM-YYYY, MM/YY, or Mon-YYYY`,
      'INVALID_EXPIRY',
    );
  }
  return parsed.isoDate;
}

export function normalizePositiveInt(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new DomainError(400, `${fieldName} must be a positive integer`, 'INVALID_QUANTITY');
  }
  return value;
}

export function resolveBaseQuantityAndCosts(input: {
  unitsPerPack?: number;
  packs?: number;
  baseUnits?: number;
  costPerPack?: number | null;
  costPerBaseUnit?: number | null;
  packFieldName: string;
  baseFieldName: string;
}): {
  unitsPerPack: number;
  packs: number | null;
  baseUnits: number;
  costPerPack: number | null;
  costPerBaseUnit: number | null;
} {
  const unitsPerPack =
    input.unitsPerPack !== undefined
      ? normalizePositiveInt(input.unitsPerPack, 'unitsPerPack')
      : 1;

  let packs: number | null = null;
  let baseUnits: number;

  if (input.packs !== undefined && input.packs !== null) {
    packs = normalizePositiveInt(input.packs, input.packFieldName);
    baseUnits = packs * unitsPerPack;
    if (input.baseUnits !== undefined && input.baseUnits !== baseUnits) {
      throw new DomainError(
        400,
        `${input.baseFieldName} (${input.baseUnits}) does not match ${input.packFieldName} * unitsPerPack (${baseUnits})`,
        'QUANTITY_MISMATCH',
      );
    }
  } else if (input.baseUnits !== undefined && input.baseUnits !== null) {
    baseUnits = normalizePositiveInt(input.baseUnits, input.baseFieldName);
  } else {
    throw new DomainError(
      400,
      `Either ${input.packFieldName} or ${input.baseFieldName} must be provided`,
      'MISSING_QUANTITY',
    );
  }

  let costPerPack: number | null = null;
  if (input.costPerPack !== undefined && input.costPerPack !== null) {
    if (typeof input.costPerPack !== 'number' || !Number.isFinite(input.costPerPack) || input.costPerPack < 0) {
      throw new DomainError(400, 'costPerPack must be a non-negative number', 'INVALID_COST');
    }
    costPerPack = Number(input.costPerPack.toFixed(2));
  }

  let costPerBaseUnit: number | null = null;
  if (input.costPerBaseUnit !== undefined && input.costPerBaseUnit !== null) {
    if (
      typeof input.costPerBaseUnit !== 'number' ||
      !Number.isFinite(input.costPerBaseUnit) ||
      input.costPerBaseUnit < 0
    ) {
      throw new DomainError(400, 'costPerBaseUnit must be a non-negative number', 'INVALID_COST');
    }
    costPerBaseUnit = Number(input.costPerBaseUnit.toFixed(4));
  } else if (costPerPack !== null) {
    costPerBaseUnit = Number((costPerPack / unitsPerPack).toFixed(4));
  }

  return {
    unitsPerPack,
    packs,
    baseUnits,
    costPerPack,
    costPerBaseUnit,
  };
}
