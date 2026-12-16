import { CompanyLockManager } from './companyLock';
import {
  ImportJobReport,
  ImportJobStatusRecord,
  ImportReportSummary,
  ImportRunSession,
  ImportStoragePort,
  ScheduleClassification,
  SiteCode,
} from './types';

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

class InMemoryImportRunSession implements ImportRunSession {
  private readonly stagedSuppliers = new Map<string, StoredSupplier>();
  private readonly stagedItems = new Map<string, StoredItem>();
  private readonly stagedVariants = new Map<string, StoredVariant>();
  private readonly stagedBatches = new Map<string, StoredBatch>();
  private readonly stagedMovements = new Map<string, StoredMovement>();
  private readonly itemKeyByBarcode = new Map<string, string>();
  private committed = false;

  constructor(
    private readonly companyId: string,
    private readonly storage: InMemoryImportStorage,
    private readonly releaseLock: () => void,
  ) {
    for (const item of this.storage.getCompanyItems(companyId)) {
      if (item.barcode) {
        this.itemKeyByBarcode.set(item.barcode, item.itemKey);
      }
    }
  }

  findBarcodeConflict(barcode: string, itemKey: string): boolean {
    const existingItemKey = this.itemKeyByBarcode.get(barcode);
    return existingItemKey !== undefined && existingItemKey !== itemKey;
  }

  async ensureSupplier(name: string): Promise<{ id: string; created: boolean }> {
    const key = `${this.companyId}::${name.toUpperCase()}`;
    const existing = this.storage.getSupplierByKey(key) ?? this.stagedSuppliers.get(key);
    if (existing) {
      return { id: existing.id, created: false };
    }
    const id = this.storage.nextId('sup');
    this.stagedSuppliers.set(key, { id, companyId: this.companyId, name });
    return { id, created: true };
  }

  async ensureItem(input: {
    itemKey: string;
    name: string;
    genericName: string | null;
    manufacturer: string;
    barcode: string | null;
    schedule: ScheduleClassification;
    baseUnit: string;
    packLabel: string;
    unitsPerPack: number;
  }): Promise<{ id: string; created: boolean; variantCreated?: boolean }> {
    const key = `${this.companyId}::${input.itemKey}`;
    let existing = this.storage.getItemByKey(key) ?? this.stagedItems.get(key);
    let itemCreated = false;
    if (!existing) {
      const id = this.storage.nextId('item');
      existing = {
        id,
        companyId: this.companyId,
        itemKey: input.itemKey,
        name: input.name,
        genericName: input.genericName,
        manufacturer: input.manufacturer,
        barcode: input.barcode,
        schedule: input.schedule,
        baseUnit: input.baseUnit,
      };
      this.stagedItems.set(key, existing);
      if (input.barcode && !this.itemKeyByBarcode.has(input.barcode)) {
        this.itemKeyByBarcode.set(input.barcode, input.itemKey);
      }
      itemCreated = true;
    }

    const variantKey = `${this.companyId}::${existing.id}::${input.packLabel}`;
    const existingVariant =
      this.storage.getVariantByKey(variantKey) ?? this.stagedVariants.get(variantKey);
    let variantCreated = false;
    if (existingVariant) {
      if (existingVariant.unitsPerPack !== input.unitsPerPack) {
        throw new Error(
          `Pack conversion mismatch for ${input.name} (${input.packLabel}): expected ${existingVariant.unitsPerPack}, got ${input.unitsPerPack}`,
        );
      }
    } else {
      this.stagedVariants.set(variantKey, {
        id: this.storage.nextId('var'),
        companyId: this.companyId,
        itemId: existing.id,
        packLabel: input.packLabel,
        unitsPerPack: input.unitsPerPack,
      });
      variantCreated = true;
    }

    return { id: existing.id, created: itemCreated, variantCreated };
  }

  async ensureBatch(input: {
    itemId: string;
    batchNumber: string;
    expiryDate: string;
    costPerBaseUnit: number | null;
    sourceFingerprint: string;
  }): Promise<{ id: string; created: boolean }> {
    const key = `${this.companyId}::${input.itemId}::${input.batchNumber}`;
    const existing = this.storage.getBatchByKey(key) ?? this.stagedBatches.get(key);
    if (existing) {
      return { id: existing.id, created: false };
    }
    const id = this.storage.nextId('batch');
    this.stagedBatches.set(key, { id, companyId: this.companyId, ...input });
    return { id, created: true };
  }

  async postOpeningStockIfAbsent(input: {
    idempotencyKey: string;
    itemId: string;
    siteCode: SiteCode;
    batchId: string;
    quantityDelta: number;
    performedBy: string;
    sourceRowNumber: number;
  }): Promise<{ posted: boolean }> {
    const key = `${this.companyId}::${input.idempotencyKey}`;
    if (this.storage.hasMovementKey(key) || this.stagedMovements.has(key)) {
      return { posted: false };
    }
    const id = this.storage.nextId('mov');
    this.stagedMovements.set(key, { id, companyId: this.companyId, ...input });
    return { posted: true };
  }

  async commitAndSaveReport(report: ImportJobReport): Promise<void> {
    if (this.committed) {
      throw new Error('ImportRunSession has already been committed');
    }
    const normalizedReport: ImportJobReport = {
      ...report,
      summary: {
        ...report.summary,
        status: 'completed',
        errorMessage: null,
      },
    };

    // Persist report first so if saveJobReport fails, staged entities are never applied.
    await this.storage.saveJobReport(normalizedReport);

    this.storage.commitStagedEntities({
      suppliers: this.stagedSuppliers,
      items: this.stagedItems,
      variants: this.stagedVariants,
      batches: this.stagedBatches,
      movements: this.stagedMovements,
    });
    this.committed = true;
  }

  dispose(): void {
    this.releaseLock();
  }
}

/**
 * In-memory implementation of ImportStoragePort used for standalone execution
 * and automated idempotency/concurrency tests without PostgreSQL.
 */
export class InMemoryImportStorage implements ImportStoragePort {
  private readonly locks = new CompanyLockManager();
  private readonly suppliers = new Map<string, StoredSupplier>();
  private readonly items = new Map<string, StoredItem>();
  private readonly variants = new Map<string, StoredVariant>();
  private readonly batches = new Map<string, StoredBatch>();
  private readonly movements = new Map<string, StoredMovement>();
  private readonly reports = new Map<string, ImportJobReport>();
  private readonly statuses = new Map<string, ImportJobStatusRecord>();
  private seq = 0;

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  getCompanyItems(companyId: string): StoredItem[] {
    const out: StoredItem[] = [];
    for (const item of this.items.values()) {
      if (item.companyId === companyId) {
        out.push(item);
      }
    }
    return out;
  }

  getSupplierByKey(key: string): StoredSupplier | undefined {
    return this.suppliers.get(key);
  }

  getItemByKey(key: string): StoredItem | undefined {
    return this.items.get(key);
  }

  getVariantByKey(key: string): StoredVariant | undefined {
    return this.variants.get(key);
  }

  getBatchByKey(key: string): StoredBatch | undefined {
    return this.batches.get(key);
  }

  hasMovementKey(key: string): boolean {
    return this.movements.has(key);
  }

  commitStagedEntities(staged: {
    suppliers: Map<string, StoredSupplier>;
    items: Map<string, StoredItem>;
    variants: Map<string, StoredVariant>;
    batches: Map<string, StoredBatch>;
    movements: Map<string, StoredMovement>;
  }): void {
    for (const [k, v] of staged.suppliers) this.suppliers.set(k, v);
    for (const [k, v] of staged.items) this.items.set(k, v);
    for (const [k, v] of staged.variants) this.variants.set(k, v);
    for (const [k, v] of staged.batches) this.batches.set(k, v);
    for (const [k, v] of staged.movements) this.movements.set(k, v);
  }

  async beginRun(companyId: string): Promise<ImportRunSession> {
    const release = await this.locks.acquire(companyId);
    return new InMemoryImportRunSession(companyId, this, release);
  }

  async markJobQueued(input: {
    jobId: string;
    companyId: string;
    fileName: string;
    referenceDate: string;
    performedBy: string;
  }): Promise<void> {
    const key = `${input.companyId}::${input.jobId}`;
    this.statuses.set(key, {
      jobId: input.jobId,
      companyId: input.companyId,
      status: 'queued',
      fileName: input.fileName,
      referenceDate: input.referenceDate,
      errorMessage: null,
      summary: null,
    });
  }

  async markJobProcessing(companyId: string, jobId: string): Promise<void> {
    const key = `${companyId}::${jobId}`;
    const existing = this.statuses.get(key);
    if (existing) {
      existing.status = 'processing';
    }
  }

  async markJobFailed(input: {
    jobId: string;
    companyId: string;
    fileName: string;
    fileFingerprint?: string;
    referenceDate: string;
    performedBy: string;
    errorMessage: string;
  }): Promise<void> {
    const key = `${input.companyId}::${input.jobId}`;
    this.statuses.set(key, {
      jobId: input.jobId,
      companyId: input.companyId,
      status: 'failed',
      fileName: input.fileName,
      referenceDate: input.referenceDate,
      errorMessage: input.errorMessage,
      summary: null,
    });
  }

  async saveJobReport(report: ImportJobReport): Promise<void> {
    const key = `${report.summary.companyId}::${report.summary.jobId}`;
    const completedSummary: ImportReportSummary = {
      ...report.summary,
      status: 'completed',
      errorMessage: null,
    };
    this.reports.set(key, { ...report, summary: completedSummary });
    this.statuses.set(key, {
      jobId: completedSummary.jobId,
      companyId: completedSummary.companyId,
      status: 'completed',
      fileName: completedSummary.fileName,
      referenceDate: completedSummary.referenceDate,
      errorMessage: null,
      summary: completedSummary,
    });
  }

  async getJobStatus(companyId: string, jobId: string): Promise<ImportJobStatusRecord | null> {
    return this.statuses.get(`${companyId}::${jobId}`) ?? null;
  }

  async getJobReport(companyId: string, jobId: string): Promise<ImportJobReport | null> {
    return this.reports.get(`${companyId}::${jobId}`) ?? null;
  }

  async listJobReports(companyId: string): Promise<ImportReportSummary[]> {
    const list: ImportReportSummary[] = [];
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
