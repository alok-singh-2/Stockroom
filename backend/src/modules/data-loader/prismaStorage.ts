import crypto from 'node:crypto';
import {
  ImportJobStatus,
  ImportRowOutcome,
  Prisma,
  PrismaClient,
} from '../../../generated/prisma/client';
import { CompanyLockManager } from './companyLock';
import {
  ImportJobLifecycleStatus,
  ImportJobReport,
  ImportJobStatusRecord,
  ImportReportSummary,
  ImportRunSession,
  ImportStoragePort,
  RowOutcome,
  RowReportEntry,
  SITE_CODES,
  ScheduleClassification,
  SiteCode,
} from './types';

function hashKey(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function makeSupplierCode(canonicalName: string): string {
  const slug = canonicalName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24);
  const digest = hashKey(canonicalName.toUpperCase()).slice(0, 6).toUpperCase();
  return `SUP_${slug}_${digest}`;
}

function makeItemCode(itemKey: string): string {
  return `ITM_${hashKey(itemKey).slice(0, 16).toUpperCase()}`;
}

function toPrismaOutcome(outcome: RowOutcome): ImportRowOutcome {
  if (outcome === 'loaded') return 'LOADED';
  if (outcome === 'corrected') return 'CORRECTED';
  return 'SKIPPED';
}

function fromPrismaOutcome(outcome: ImportRowOutcome): RowOutcome {
  if (outcome === 'LOADED') return 'loaded';
  if (outcome === 'CORRECTED') return 'corrected';
  return 'skipped';
}

function fromPrismaJobStatus(status: ImportJobStatus): ImportJobLifecycleStatus {
  if (status === 'QUEUED') return 'queued';
  if (status === 'PROCESSING') return 'processing';
  if (status === 'FAILED') return 'failed';
  return 'completed';
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function mapJobToSummary(job: {
  id: string;
  companyId: string;
  fileName: string;
  fileFingerprint: string;
  referenceDate: string;
  performedBy: string;
  status: ImportJobStatus;
  errorMessage: string | null;
  totalRows: number;
  loadedCount: number;
  correctedCount: number;
  skippedCount: number;
  suppliersUpserted: number;
  itemsUpserted: number;
  batchesUpserted: number;
  movementsPosted: number;
  movementsSkippedIdempotent: number;
}): ImportReportSummary {
  return {
    jobId: job.id,
    companyId: job.companyId,
    fileName: job.fileName,
    fileFingerprint: job.fileFingerprint,
    referenceDate: job.referenceDate,
    performedBy: job.performedBy,
    status: fromPrismaJobStatus(job.status),
    errorMessage: job.errorMessage,
    totalRows: job.totalRows,
    loadedCount: job.loadedCount,
    correctedCount: job.correctedCount,
    skippedCount: job.skippedCount,
    suppliersUpserted: job.suppliersUpserted,
    itemsUpserted: job.itemsUpserted,
    batchesUpserted: job.batchesUpserted,
    movementsPosted: job.movementsPosted,
    movementsSkippedIdempotent: job.movementsSkippedIdempotent,
  };
}

class PrismaImportRunSession implements ImportRunSession {
  private pendingSuppliers: Prisma.SupplierCreateManyInput[] = [];
  private pendingItems: Prisma.ItemCreateManyInput[] = [];
  private pendingVariants: Prisma.ItemVariantCreateManyInput[] = [];
  private pendingItemSuppliers: Prisma.ItemSupplierCreateManyInput[] = [];
  private pendingBatches: Prisma.BatchCreateManyInput[] = [];
  private pendingMovements: Prisma.StockMovementCreateManyInput[] = [];
  private committed = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly companyId: string,
    private readonly siteIdByCode: Map<string, string>,
    private readonly userIdSet: Set<string>,
    private readonly supplierIdByCode: Map<string, string>,
    private readonly itemIdByCode: Map<string, string>,
    private readonly itemCodeByBarcode: Map<string, string>,
    private readonly variantByKey: Map<string, { id: string; unitsPerPack: number }>,
    private readonly itemSupplierKeys: Set<string>,
    private readonly batchIdByKey: Map<string, string>,
    private readonly movementIdempotencyKeys: Set<string>,
    private readonly releaseLock: () => void,
  ) {}

  findBarcodeConflict(barcode: string, itemKey: string): boolean {
    const existingItemCode = this.itemCodeByBarcode.get(barcode);
    return existingItemCode !== undefined && existingItemCode !== makeItemCode(itemKey);
  }

  async ensureSupplier(name: string): Promise<{ id: string; created: boolean }> {
    const supplierCode = makeSupplierCode(name);
    const existingId = this.supplierIdByCode.get(supplierCode);
    if (existingId) {
      return { id: existingId, created: false };
    }
    const id = crypto.randomUUID();
    this.supplierIdByCode.set(supplierCode, id);
    this.pendingSuppliers.push({
      id,
      companyId: this.companyId,
      supplierCode,
      name,
      isActive: true,
    });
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
    const itemCode = makeItemCode(input.itemKey);
    let itemId = this.itemIdByCode.get(itemCode);
    let itemCreated = false;

    if (!itemId) {
      itemId = crypto.randomUUID();
      this.itemIdByCode.set(itemCode, itemId);
      if (input.barcode && !this.itemCodeByBarcode.has(input.barcode)) {
        this.itemCodeByBarcode.set(input.barcode, itemCode);
      }
      this.pendingItems.push({
        id: itemId,
        companyId: this.companyId,
        itemCode,
        name: input.name,
        genericName: input.genericName,
        barcode: input.barcode,
        schedule: input.schedule,
        baseUnit: input.baseUnit,
        manufacturer: input.manufacturer,
        isActive: true,
      });
      itemCreated = true;
    }

    const variantKey = `${itemId}::${input.packLabel}`;
    const existingVariant = this.variantByKey.get(variantKey);
    let variantCreated = false;
    if (existingVariant) {
      if (existingVariant.unitsPerPack !== input.unitsPerPack) {
        throw new Error(
          `Pack conversion mismatch for ${input.name} (${input.packLabel}): expected ${existingVariant.unitsPerPack}, got ${input.unitsPerPack}`,
        );
      }
    } else {
      const variantId = crypto.randomUUID();
      this.variantByKey.set(variantKey, {
        id: variantId,
        unitsPerPack: input.unitsPerPack,
      });
      this.pendingVariants.push({
        id: variantId,
        companyId: this.companyId,
        itemId,
        packLabel: input.packLabel,
        unitsPerPack: input.unitsPerPack,
        barcode: input.barcode,
        isActive: true,
      });
      variantCreated = true;
    }

    return { id: itemId, created: itemCreated, variantCreated };
  }

  async ensureItemSupplier(itemId: string, supplierId: string): Promise<void> {
    const key = `${itemId}::${supplierId}`;
    if (this.itemSupplierKeys.has(key)) {
      return;
    }
    this.itemSupplierKeys.add(key);
    this.pendingItemSuppliers.push({
      id: crypto.randomUUID(),
      companyId: this.companyId,
      itemId,
      supplierId,
    });
  }

  async ensureBatch(input: {
    itemId: string;
    batchNumber: string;
    expiryDate: string;
    costPerBaseUnit: number | null;
    sourceFingerprint: string;
  }): Promise<{ id: string; created: boolean }> {
    const key = `${input.itemId}::${input.batchNumber}`;
    const existingId = this.batchIdByKey.get(key);
    if (existingId) {
      return { id: existingId, created: false };
    }
    const id = crypto.randomUUID();
    this.batchIdByKey.set(key, id);
    this.pendingBatches.push({
      id,
      companyId: this.companyId,
      itemId: input.itemId,
      batchNumber: input.batchNumber,
      expiryDate: new Date(`${input.expiryDate}T00:00:00.000Z`),
      costPerBaseUnit:
        input.costPerBaseUnit === null
          ? null
          : new Prisma.Decimal(input.costPerBaseUnit.toFixed(4)),
    });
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
    if (this.movementIdempotencyKeys.has(input.idempotencyKey)) {
      return { posted: false };
    }
    const siteId = this.siteIdByCode.get(input.siteCode);
    if (!siteId) {
      throw new Error(`Unknown site code "${input.siteCode}" for company "${this.companyId}"`);
    }

    this.movementIdempotencyKeys.add(input.idempotencyKey);
    const resolvedUserId = this.userIdSet.has(input.performedBy) ? input.performedBy : null;

    this.pendingMovements.push({
      id: crypto.randomUUID(),
      companyId: this.companyId,
      itemId: input.itemId,
      siteId,
      batchId: input.batchId,
      quantityDelta: input.quantityDelta,
      movementType: 'OPENING_STOCK',
      referenceType: 'DATA_IMPORT',
      referenceId: `ROW_${input.sourceRowNumber}`,
      reasonCode: 'OPENING_STOCK',
      reasonNote: `Legacy data load row #${input.sourceRowNumber} (${input.performedBy})`,
      performedBy: resolvedUserId,
      idempotencyKey: input.idempotencyKey,
    });
    return { posted: true };
  }

  async commitAndSaveReport(report: ImportJobReport): Promise<void> {
    if (this.committed) {
      throw new Error('PrismaImportRunSession has already been committed');
    }

    const s = report.summary;
    const performedBy = s.performedBy ?? 'system';

    // Persist domain entities AND import job + staging rows inside ONE atomic transaction.
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${this.companyId}))`;

        if (this.pendingSuppliers.length > 0) {
          await tx.supplier.createMany({ data: this.pendingSuppliers, skipDuplicates: true });
        }
        for (const chunk of chunkArray(this.pendingItems, 1000)) {
          await tx.item.createMany({ data: chunk, skipDuplicates: true });
        }
        for (const chunk of chunkArray(this.pendingVariants, 1000)) {
          await tx.itemVariant.createMany({ data: chunk, skipDuplicates: true });
        }
        for (const chunk of chunkArray(this.pendingItemSuppliers, 1000)) {
          await tx.itemSupplier.createMany({ data: chunk, skipDuplicates: true });
        }
        for (const chunk of chunkArray(this.pendingBatches, 1000)) {
          await tx.batch.createMany({ data: chunk, skipDuplicates: true });
        }
        for (const chunk of chunkArray(this.pendingMovements, 1500)) {
          await tx.stockMovement.createMany({ data: chunk, skipDuplicates: true });
        }

        await tx.importJob.upsert({
          where: {
            companyId_id: {
              companyId: s.companyId,
              id: s.jobId,
            },
          },
          update: {
            fileName: s.fileName,
            fileFingerprint: s.fileFingerprint,
            referenceDate: s.referenceDate,
            status: 'COMPLETED',
            errorMessage: null,
            totalRows: s.totalRows,
            loadedCount: s.loadedCount,
            correctedCount: s.correctedCount,
            skippedCount: s.skippedCount,
            suppliersUpserted: s.suppliersUpserted,
            itemsUpserted: s.itemsUpserted,
            batchesUpserted: s.batchesUpserted,
            movementsPosted: s.movementsPosted,
            movementsSkippedIdempotent: s.movementsSkippedIdempotent,
            performedBy,
            completedAt: new Date(),
          },
          create: {
            id: s.jobId,
            companyId: s.companyId,
            fileName: s.fileName,
            fileFingerprint: s.fileFingerprint,
            referenceDate: s.referenceDate,
            status: 'COMPLETED',
            errorMessage: null,
            totalRows: s.totalRows,
            loadedCount: s.loadedCount,
            correctedCount: s.correctedCount,
            skippedCount: s.skippedCount,
            suppliersUpserted: s.suppliersUpserted,
            itemsUpserted: s.itemsUpserted,
            batchesUpserted: s.batchesUpserted,
            movementsPosted: s.movementsPosted,
            movementsSkippedIdempotent: s.movementsSkippedIdempotent,
            performedBy,
            completedAt: new Date(),
          },
        });

        await tx.importStagingRow.deleteMany({
          where: { companyId: s.companyId, importJobId: s.jobId },
        });

        const stagingRows: Prisma.ImportStagingRowCreateManyInput[] = report.rows.map((r) => ({
          companyId: s.companyId,
          importJobId: s.jobId,
          rowNumber: r.rowNumber,
          excelRowNum: r.excelRowNumber,
          itemName: r.itemName,
          genericName: r.genericName,
          canonicalSupplier: r.canonicalSupplier,
          canonicalManufacturer: r.canonicalManufacturer,
          barcode: r.barcode,
          packLabel: r.packLabel,
          baseUnit: r.baseUnit,
          unitsPerPack: r.unitsPerPack,
          schedule: r.schedule,
          expiryDate: r.expiryDate,
          costPerPack: r.costPerPack === null ? null : new Prisma.Decimal(r.costPerPack.toFixed(2)),
          costPerBaseUnit:
            r.costPerBaseUnit === null ? null : new Prisma.Decimal(r.costPerBaseUnit.toFixed(4)),
          totalOpeningBaseUnits: r.totalOpeningBaseUnits,
          outcome: toPrismaOutcome(r.outcome),
          alreadyLoaded: r.alreadyLoaded,
          corrections: r.corrections,
          reasons: r.reasons,
        }));

        for (const chunk of chunkArray(stagingRows, 1000)) {
          await tx.importStagingRow.createMany({ data: chunk });
        }
      },
      { timeout: 60_000 },
    );

    this.pendingSuppliers = [];
    this.pendingItems = [];
    this.pendingVariants = [];
    this.pendingItemSuppliers = [];
    this.pendingBatches = [];
    this.pendingMovements = [];
    this.committed = true;
  }

  dispose(): void {
    this.releaseLock();
  }
}

export class PrismaImportStorage implements ImportStoragePort {
  private readonly locks = new CompanyLockManager();

  constructor(private readonly prisma: PrismaClient) {}

  async beginRun(companyId: string): Promise<ImportRunSession> {
    const releaseLock = await this.locks.acquire(companyId);

    try {
      const [sites, users, suppliers, items, variants, itemSuppliers, batches, movements] =
        await Promise.all([
          this.prisma.site.findMany({
            where: { companyId },
            select: { id: true, code: true },
          }),
          this.prisma.user.findMany({
            select: { id: true },
          }),
          this.prisma.supplier.findMany({
            where: { companyId },
            select: { id: true, supplierCode: true },
          }),
          this.prisma.item.findMany({
            where: { companyId },
            select: { id: true, itemCode: true, barcode: true },
          }),
          this.prisma.itemVariant.findMany({
            where: { companyId },
            select: { id: true, itemId: true, packLabel: true, unitsPerPack: true },
          }),
          this.prisma.itemSupplier.findMany({
            where: { companyId },
            select: { itemId: true, supplierId: true },
          }),
          this.prisma.batch.findMany({
            where: { companyId },
            select: { id: true, itemId: true, batchNumber: true },
          }),
          this.prisma.stockMovement.findMany({
            where: { companyId, idempotencyKey: { not: null } },
            select: { idempotencyKey: true },
          }),
        ]);

      const siteIdByCode = new Map<string, string>();
      for (const s of sites) siteIdByCode.set(s.code, s.id);
      for (const code of SITE_CODES) {
        if (!siteIdByCode.has(code)) {
          throw new Error(`Missing required site "${code}" for company "${companyId}"`);
        }
      }

      const userIdSet = new Set<string>();
      for (const u of users) userIdSet.add(u.id);

      const supplierIdByCode = new Map<string, string>();
      for (const sup of suppliers) supplierIdByCode.set(sup.supplierCode, sup.id);

      const itemIdByCode = new Map<string, string>();
      const itemCodeByBarcode = new Map<string, string>();
      for (const it of items) {
        itemIdByCode.set(it.itemCode, it.id);
        if (it.barcode && !itemCodeByBarcode.has(it.barcode)) {
          itemCodeByBarcode.set(it.barcode, it.itemCode);
        }
      }

      const variantByKey = new Map<string, { id: string; unitsPerPack: number }>();
      for (const v of variants) {
        variantByKey.set(`${v.itemId}::${v.packLabel}`, {
          id: v.id,
          unitsPerPack: v.unitsPerPack,
        });
      }

      const itemSupplierKeys = new Set<string>();
      for (const isup of itemSuppliers) {
        itemSupplierKeys.add(`${isup.itemId}::${isup.supplierId}`);
      }

      const batchIdByKey = new Map<string, string>();
      for (const b of batches) {
        batchIdByKey.set(`${b.itemId}::${b.batchNumber}`, b.id);
      }

      const movementIdempotencyKeys = new Set<string>();
      for (const m of movements) {
        if (m.idempotencyKey) {
          movementIdempotencyKeys.add(m.idempotencyKey);
        }
      }

      return new PrismaImportRunSession(
        this.prisma,
        companyId,
        siteIdByCode,
        userIdSet,
        supplierIdByCode,
        itemIdByCode,
        itemCodeByBarcode,
        variantByKey,
        itemSupplierKeys,
        batchIdByKey,
        movementIdempotencyKeys,
        releaseLock,
      );
    } catch (err) {
      releaseLock();
      throw err;
    }
  }

  async markJobQueued(input: {
    jobId: string;
    companyId: string;
    fileName: string;
    referenceDate: string;
    performedBy: string;
  }): Promise<void> {
    await this.prisma.importJob.upsert({
      where: {
        companyId_id: {
          companyId: input.companyId,
          id: input.jobId,
        },
      },
      update: {
        fileName: input.fileName,
        referenceDate: input.referenceDate,
        status: 'QUEUED',
        errorMessage: null,
        performedBy: input.performedBy,
        completedAt: null,
      },
      create: {
        id: input.jobId,
        companyId: input.companyId,
        fileName: input.fileName,
        fileFingerprint: '',
        referenceDate: input.referenceDate,
        status: 'QUEUED',
        errorMessage: null,
        performedBy: input.performedBy,
      },
    });
  }

  async markJobProcessing(companyId: string, jobId: string): Promise<void> {
    await this.prisma.importJob.updateMany({
      where: { companyId, id: jobId },
      data: { status: 'PROCESSING', errorMessage: null },
    });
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
    await this.prisma.importJob.upsert({
      where: {
        companyId_id: {
          companyId: input.companyId,
          id: input.jobId,
        },
      },
      update: {
        fileName: input.fileName,
        ...(input.fileFingerprint ? { fileFingerprint: input.fileFingerprint } : {}),
        referenceDate: input.referenceDate,
        status: 'FAILED',
        errorMessage: input.errorMessage,
        performedBy: input.performedBy,
        completedAt: new Date(),
      },
      create: {
        id: input.jobId,
        companyId: input.companyId,
        fileName: input.fileName,
        fileFingerprint: input.fileFingerprint ?? '',
        referenceDate: input.referenceDate,
        status: 'FAILED',
        errorMessage: input.errorMessage,
        performedBy: input.performedBy,
        completedAt: new Date(),
      },
    });
  }

  async saveJobReport(report: ImportJobReport): Promise<void> {
    const s = report.summary;
    const performedBy = s.performedBy ?? 'system';
    await this.prisma.$transaction(
      async (tx) => {
        await tx.importJob.upsert({
          where: {
            companyId_id: {
              companyId: s.companyId,
              id: s.jobId,
            },
          },
          update: {
            status: 'COMPLETED',
            errorMessage: null,
            totalRows: s.totalRows,
            loadedCount: s.loadedCount,
            correctedCount: s.correctedCount,
            skippedCount: s.skippedCount,
            suppliersUpserted: s.suppliersUpserted,
            itemsUpserted: s.itemsUpserted,
            batchesUpserted: s.batchesUpserted,
            movementsPosted: s.movementsPosted,
            movementsSkippedIdempotent: s.movementsSkippedIdempotent,
            performedBy,
            completedAt: new Date(),
          },
          create: {
            id: s.jobId,
            companyId: s.companyId,
            fileName: s.fileName,
            fileFingerprint: s.fileFingerprint,
            referenceDate: s.referenceDate,
            status: 'COMPLETED',
            errorMessage: null,
            totalRows: s.totalRows,
            loadedCount: s.loadedCount,
            correctedCount: s.correctedCount,
            skippedCount: s.skippedCount,
            suppliersUpserted: s.suppliersUpserted,
            itemsUpserted: s.itemsUpserted,
            batchesUpserted: s.batchesUpserted,
            movementsPosted: s.movementsPosted,
            movementsSkippedIdempotent: s.movementsSkippedIdempotent,
            performedBy,
            completedAt: new Date(),
          },
        });

        await tx.importStagingRow.deleteMany({
          where: { companyId: s.companyId, importJobId: s.jobId },
        });

        const stagingRows: Prisma.ImportStagingRowCreateManyInput[] = report.rows.map((r) => ({
          companyId: s.companyId,
          importJobId: s.jobId,
          rowNumber: r.rowNumber,
          excelRowNum: r.excelRowNumber,
          itemName: r.itemName,
          genericName: r.genericName,
          canonicalSupplier: r.canonicalSupplier,
          canonicalManufacturer: r.canonicalManufacturer,
          barcode: r.barcode,
          packLabel: r.packLabel,
          baseUnit: r.baseUnit,
          unitsPerPack: r.unitsPerPack,
          schedule: r.schedule,
          expiryDate: r.expiryDate,
          costPerPack: r.costPerPack === null ? null : new Prisma.Decimal(r.costPerPack.toFixed(2)),
          costPerBaseUnit:
            r.costPerBaseUnit === null ? null : new Prisma.Decimal(r.costPerBaseUnit.toFixed(4)),
          totalOpeningBaseUnits: r.totalOpeningBaseUnits,
          outcome: toPrismaOutcome(r.outcome),
          alreadyLoaded: r.alreadyLoaded,
          corrections: r.corrections,
          reasons: r.reasons,
        }));

        for (const chunk of chunkArray(stagingRows, 1000)) {
          await tx.importStagingRow.createMany({ data: chunk });
        }
      },
      { timeout: 60_000 },
    );
  }

  async getJobStatus(companyId: string, jobId: string): Promise<ImportJobStatusRecord | null> {
    const job = await this.prisma.importJob.findUnique({
      where: { companyId_id: { companyId, id: jobId } },
    });
    if (!job) {
      return null;
    }
    const status = fromPrismaJobStatus(job.status);
    return {
      jobId: job.id,
      companyId: job.companyId,
      status,
      fileName: job.fileName,
      referenceDate: job.referenceDate,
      errorMessage: job.errorMessage,
      summary: status === 'completed' ? mapJobToSummary(job) : null,
    };
  }

  async getJobReport(companyId: string, jobId: string): Promise<ImportJobReport | null> {
    const job = await this.prisma.importJob.findUnique({
      where: { companyId_id: { companyId, id: jobId } },
      include: {
        stagingRows: {
          orderBy: { rowNumber: 'asc' },
        },
      },
    });

    if (!job || job.status !== 'COMPLETED') {
      return null;
    }

    const summary = mapJobToSummary(job);

    const rows: RowReportEntry[] = job.stagingRows.map((r) => ({
      rowNumber: r.rowNumber,
      excelRowNumber: r.excelRowNum,
      outcome: fromPrismaOutcome(r.outcome),
      itemName: r.itemName,
      genericName: r.genericName,
      canonicalSupplier: r.canonicalSupplier,
      canonicalManufacturer: r.canonicalManufacturer,
      barcode: r.barcode,
      packLabel: r.packLabel,
      baseUnit: r.baseUnit,
      unitsPerPack: r.unitsPerPack,
      schedule: (r.schedule as ScheduleClassification) ?? 'NONE',
      expiryDate: r.expiryDate,
      costPerPack: r.costPerPack ? Number(r.costPerPack) : null,
      costPerBaseUnit: r.costPerBaseUnit ? Number(r.costPerBaseUnit) : null,
      totalOpeningBaseUnits: r.totalOpeningBaseUnits,
      alreadyLoaded: r.alreadyLoaded,
      corrections: Array.isArray(r.corrections) ? (r.corrections as string[]) : [],
      reasons: Array.isArray(r.reasons) ? (r.reasons as string[]) : [],
    }));

    return { summary, rows };
  }

  async listJobReports(companyId: string): Promise<ImportReportSummary[]> {
    const jobs = await this.prisma.importJob.findMany({
      where: { companyId },
      orderBy: { createdAt: 'desc' },
    });
    return jobs.map(mapJobToSummary);
  }

  async getDbSnapshotCounts(companyId: string): Promise<{
    suppliers: number;
    items: number;
    variants: number;
    batches: number;
    movements: number;
    totalStockUnits: number;
  }> {
    const [suppliers, items, variants, batches, movements, stockAgg] = await Promise.all([
      this.prisma.supplier.count({ where: { companyId } }),
      this.prisma.item.count({ where: { companyId } }),
      this.prisma.itemVariant.count({ where: { companyId } }),
      this.prisma.batch.count({ where: { companyId } }),
      this.prisma.stockMovement.count({ where: { companyId } }),
      this.prisma.stockMovement.aggregate({
        where: { companyId },
        _sum: { quantityDelta: true },
      }),
    ]);

    return {
      suppliers,
      items,
      variants,
      batches,
      movements,
      totalStockUnits: stockAgg._sum.quantityDelta ?? 0,
    };
  }
}
