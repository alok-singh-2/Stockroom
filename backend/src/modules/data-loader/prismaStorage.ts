import crypto from 'node:crypto';
import {
  ImportRowOutcome,
  Prisma,
  PrismaClient,
} from '../../../generated/prisma/client';
import {
  ImportJobReport,
  ImportReportSummary,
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

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export class PrismaImportStorage implements ImportStoragePort {
  private siteIdByCode = new Map<string, string>();
  private userIdSet = new Set<string>();
  private supplierIdByCode = new Map<string, string>();
  private itemIdByCode = new Map<string, string>();
  private variantByKey = new Map<string, { id: string; unitsPerPack: number }>();
  private itemSupplierKeys = new Set<string>();
  private batchIdByKey = new Map<string, string>();
  private movementIdempotencyKeys = new Set<string>();

  private pendingSuppliers: Prisma.SupplierCreateManyInput[] = [];
  private pendingItems: Prisma.ItemCreateManyInput[] = [];
  private pendingVariants: Prisma.ItemVariantCreateManyInput[] = [];
  private pendingItemSuppliers: Prisma.ItemSupplierCreateManyInput[] = [];
  private pendingBatches: Prisma.BatchCreateManyInput[] = [];
  private pendingMovements: Prisma.StockMovementCreateManyInput[] = [];

  constructor(private readonly prisma: PrismaClient) {}

  async prepareCompany(companyId: string): Promise<void> {
    this.siteIdByCode.clear();
    this.userIdSet.clear();
    this.supplierIdByCode.clear();
    this.itemIdByCode.clear();
    this.variantByKey.clear();
    this.itemSupplierKeys.clear();
    this.batchIdByKey.clear();
    this.movementIdempotencyKeys.clear();

    this.pendingSuppliers = [];
    this.pendingItems = [];
    this.pendingVariants = [];
    this.pendingItemSuppliers = [];
    this.pendingBatches = [];
    this.pendingMovements = [];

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
          select: { id: true, itemCode: true },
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

    for (const s of sites) this.siteIdByCode.set(s.code, s.id);
    for (const code of SITE_CODES) {
      if (!this.siteIdByCode.has(code)) {
        throw new Error(`Missing required site "${code}" for company "${companyId}"`);
      }
    }

    for (const u of users) this.userIdSet.add(u.id);
    for (const sup of suppliers) this.supplierIdByCode.set(sup.supplierCode, sup.id);
    for (const it of items) this.itemIdByCode.set(it.itemCode, it.id);
    for (const v of variants) {
      this.variantByKey.set(`${v.itemId}::${v.packLabel}`, {
        id: v.id,
        unitsPerPack: v.unitsPerPack,
      });
    }
    for (const isup of itemSuppliers) {
      this.itemSupplierKeys.add(`${isup.itemId}::${isup.supplierId}`);
    }
    for (const b of batches) {
      this.batchIdByKey.set(`${b.itemId}::${b.batchNumber}`, b.id);
    }
    for (const m of movements) {
      if (m.idempotencyKey) {
        this.movementIdempotencyKeys.add(m.idempotencyKey);
      }
    }
  }

  async ensureSupplier(companyId: string, name: string): Promise<{ id: string; created: boolean }> {
    const supplierCode = makeSupplierCode(name);
    const existingId = this.supplierIdByCode.get(supplierCode);
    if (existingId) {
      return { id: existingId, created: false };
    }
    const id = crypto.randomUUID();
    this.supplierIdByCode.set(supplierCode, id);
    this.pendingSuppliers.push({
      id,
      companyId,
      supplierCode,
      name,
      isActive: true,
    });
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
    const itemCode = makeItemCode(input.itemKey);
    let itemId = this.itemIdByCode.get(itemCode);
    let itemCreated = false;

    if (!itemId) {
      itemId = crypto.randomUUID();
      this.itemIdByCode.set(itemCode, itemId);
      this.pendingItems.push({
        id: itemId,
        companyId,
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
        companyId,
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

  async ensureItemSupplier(
    companyId: string,
    itemId: string,
    supplierId: string,
  ): Promise<void> {
    const key = `${itemId}::${supplierId}`;
    if (this.itemSupplierKeys.has(key)) {
      return;
    }
    this.itemSupplierKeys.add(key);
    this.pendingItemSuppliers.push({
      id: crypto.randomUUID(),
      companyId,
      itemId,
      supplierId,
    });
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
    const key = `${input.itemId}::${input.batchNumber}`;
    const existingId = this.batchIdByKey.get(key);
    if (existingId) {
      return { id: existingId, created: false };
    }
    const id = crypto.randomUUID();
    this.batchIdByKey.set(key, id);
    this.pendingBatches.push({
      id,
      companyId,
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
    if (this.movementIdempotencyKeys.has(input.idempotencyKey)) {
      return { posted: false };
    }
    const siteId = this.siteIdByCode.get(input.siteCode);
    if (!siteId) {
      throw new Error(`Unknown site code "${input.siteCode}" for company "${companyId}"`);
    }

    this.movementIdempotencyKeys.add(input.idempotencyKey);
    const resolvedUserId = this.userIdSet.has(input.performedBy) ? input.performedBy : null;

    this.pendingMovements.push({
      id: crypto.randomUUID(),
      companyId,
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

  async commitRun(_companyId: string): Promise<void> {
    if (
      this.pendingSuppliers.length === 0 &&
      this.pendingItems.length === 0 &&
      this.pendingVariants.length === 0 &&
      this.pendingItemSuppliers.length === 0 &&
      this.pendingBatches.length === 0 &&
      this.pendingMovements.length === 0
    ) {
      return;
    }

    await this.prisma.$transaction(
      async (tx) => {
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
      },
      { timeout: 60_000 },
    );

    this.pendingSuppliers = [];
    this.pendingItems = [];
    this.pendingVariants = [];
    this.pendingItemSuppliers = [];
    this.pendingBatches = [];
    this.pendingMovements = [];
  }

  async saveJobReport(report: ImportJobReport): Promise<void> {
    const s = report.summary;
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
            totalRows: s.totalRows,
            loadedCount: s.loadedCount,
            correctedCount: s.correctedCount,
            skippedCount: s.skippedCount,
            suppliersUpserted: s.suppliersUpserted,
            itemsUpserted: s.itemsUpserted,
            batchesUpserted: s.batchesUpserted,
            movementsPosted: s.movementsPosted,
            movementsSkippedIdempotent: s.movementsSkippedIdempotent,
            completedAt: new Date(),
          },
          create: {
            id: s.jobId,
            companyId: s.companyId,
            fileName: s.fileName,
            fileFingerprint: s.fileFingerprint,
            referenceDate: s.referenceDate,
            status: 'COMPLETED',
            totalRows: s.totalRows,
            loadedCount: s.loadedCount,
            correctedCount: s.correctedCount,
            skippedCount: s.skippedCount,
            suppliersUpserted: s.suppliersUpserted,
            itemsUpserted: s.itemsUpserted,
            batchesUpserted: s.batchesUpserted,
            movementsPosted: s.movementsPosted,
            movementsSkippedIdempotent: s.movementsSkippedIdempotent,
            performedBy: 'system',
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

  async getJobReport(companyId: string, jobId: string): Promise<ImportJobReport | null> {
    const job = await this.prisma.importJob.findUnique({
      where: { companyId_id: { companyId, id: jobId } },
      include: {
        stagingRows: {
          orderBy: { rowNumber: 'asc' },
        },
      },
    });

    if (!job) {
      return null;
    }

    const summary: ImportReportSummary = {
      jobId: job.id,
      companyId: job.companyId,
      fileName: job.fileName,
      fileFingerprint: job.fileFingerprint,
      referenceDate: job.referenceDate,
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
    return jobs.map((job) => ({
      jobId: job.id,
      companyId: job.companyId,
      fileName: job.fileName,
      fileFingerprint: job.fileFingerprint,
      referenceDate: job.referenceDate,
      totalRows: job.totalRows,
      loadedCount: job.loadedCount,
      correctedCount: job.correctedCount,
      skippedCount: job.skippedCount,
      suppliersUpserted: job.suppliersUpserted,
      itemsUpserted: job.itemsUpserted,
      batchesUpserted: job.batchesUpserted,
      movementsPosted: job.movementsPosted,
      movementsSkippedIdempotent: job.movementsSkippedIdempotent,
    }));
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
