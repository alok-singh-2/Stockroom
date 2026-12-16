import { ImportJobReport, ImportStoragePort, ScheduleClassification, SiteCode } from './types';

interface StoredSupplier {
  id: string;
  companyId: string;
  name: string;
}

interface StoredItem {
  id: string;
  companyId: string;
  itemKey: string;
  name: string;
  genericName: string | null;
  manufacturer: string;
  barcode: string | null;
  schedule: ScheduleClassification;
  baseUnit: string;
}

interface StoredVariant {
  id: string;
  companyId: string;
  itemId: string;
  packLabel: string;
  unitsPerPack: number;
}

interface StoredBatch {
  id: string;
  companyId: string;
  itemId: string;
  batchNumber: string;
  expiryDate: string;
  costPerBaseUnit: number | null;
  sourceFingerprint: string;
}

interface StoredMovement {
  id: string;
  idempotencyKey: string;
  companyId: string;
  itemId: string;
  siteCode: SiteCode;
  batchId: string;
  quantityDelta: number;
  performedBy: string;
  sourceRowNumber: number;
}

/**
 * In-memory implementation of ImportStoragePort used for standalone execution
 * and automated idempotency tests before Alok's shared Prisma schema lands.
 */
export class InMemoryImportStorage implements ImportStoragePort {
  private suppliers = new Map<string, StoredSupplier>();
  private items = new Map<string, StoredItem>();
  private variants = new Map<string, StoredVariant>();
  private batches = new Map<string, StoredBatch>();
  private movements = new Map<string, StoredMovement>();
  private reports = new Map<string, ImportJobReport>();

  async ensureSupplier(companyId: string, name: string): Promise<{ id: string; created: boolean }> {
    const key = `${companyId}::${name.toUpperCase()}`;
    const existing = this.suppliers.get(key);
    if (existing) {
      return { id: existing.id, created: false };
    }
    const id = `sup_${this.suppliers.size + 1}`;
    this.suppliers.set(key, { id, companyId, name });
    return { id, created: true };
  }

  async ensureItem(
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
  ): Promise<{ id: string; created: boolean; variantCreated?: boolean }> {
    const key = `${companyId}::${input.itemKey}`;
    let existing = this.items.get(key);
    let itemCreated = false;
    if (!existing) {
      const id = `item_${this.items.size + 1}`;
      existing = {
        id,
        companyId,
        itemKey: input.itemKey,
        name: input.name,
        genericName: input.genericName,
        manufacturer: input.manufacturer,
        barcode: input.barcode,
        schedule: input.schedule,
        baseUnit: input.baseUnit,
      };
      this.items.set(key, existing);
      itemCreated = true;
    }

    const variantKey = `${companyId}::${existing.id}::${input.packLabel}`;
    const existingVariant = this.variants.get(variantKey);
    let variantCreated = false;
    if (existingVariant) {
      if (existingVariant.unitsPerPack !== input.unitsPerPack) {
        throw new Error(
          `Pack conversion mismatch for ${input.name} (${input.packLabel}): expected ${existingVariant.unitsPerPack}, got ${input.unitsPerPack}`,
        );
      }
    } else {
      this.variants.set(variantKey, {
        id: `var_${this.variants.size + 1}`,
        companyId,
        itemId: existing.id,
        packLabel: input.packLabel,
        unitsPerPack: input.unitsPerPack,
      });
      variantCreated = true;
    }

    return { id: existing.id, created: itemCreated, variantCreated };
  }

  async ensureBatch(
    companyId: string,
    input: {
      itemId: string;
      batchNumber: string;
      expiryDate: string;
      costPerBaseUnit: number | null;
      sourceFingerprint: string;
    },
  ): Promise<{ id: string; created: boolean }> {
    const key = `${companyId}::${input.itemId}::${input.batchNumber}::${input.expiryDate}`;
    const existing = this.batches.get(key);
    if (existing) {
      return { id: existing.id, created: false };
    }
    const id = `batch_${this.batches.size + 1}`;
    this.batches.set(key, { id, companyId, ...input });
    return { id, created: true };
  }

  async postOpeningStockIfAbsent(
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
  ): Promise<{ posted: boolean }> {
    const key = `${companyId}::${input.idempotencyKey}`;
    if (this.movements.has(key)) {
      return { posted: false };
    }
    const id = `mov_${this.movements.size + 1}`;
    this.movements.set(key, { id, companyId, ...input });
    return { posted: true };
  }

  async saveJobReport(report: ImportJobReport): Promise<void> {
    const key = `${report.summary.companyId}::${report.summary.jobId}`;
    this.reports.set(key, report);
  }

  async getJobReport(companyId: string, jobId: string): Promise<ImportJobReport | null> {
    return this.reports.get(`${companyId}::${jobId}`) ?? null;
  }

  async listJobReports(companyId: string): Promise<ImportJobReport['summary'][]> {
    const list: ImportJobReport['summary'][] = [];
    for (const report of this.reports.values()) {
      if (report.summary.companyId === companyId) {
        list.push(report.summary);
      }
    }
    return list.reverse();
  }

  getSnapshotCounts(companyId: string): {
    suppliers: number;
    items: number;
    batches: number;
    movements: number;
    totalStockUnits: number;
  } {
    let suppliers = 0;
    for (const s of this.suppliers.values()) if (s.companyId === companyId) suppliers++;
    let items = 0;
    for (const i of this.items.values()) if (i.companyId === companyId) items++;
    let batches = 0;
    for (const b of this.batches.values()) if (b.companyId === companyId) batches++;
    let movements = 0;
    let totalStockUnits = 0;
    for (const m of this.movements.values()) {
      if (m.companyId === companyId) {
        movements++;
        totalStockUnits += m.quantityDelta;
      }
    }
    return { suppliers, items, batches, movements, totalStockUnits };
  }
}
