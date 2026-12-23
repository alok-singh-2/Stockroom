import crypto from 'node:crypto';
import { PrismaClient, StockMovementType } from '../../../generated/prisma/client';
import { resolveBaseQuantityAndCosts } from '../receiving/validation';
import {
  AuthUserCompanyRecord,
  CreatePurchaseOrderInput,
  CreateReceiptInput,
  CreateReceiptResult,
  DomainError,
  InventoryStorePort,
  ProductSearchView,
  PurchaseOrderLineView,
  PurchaseOrderStatusValue,
  PurchaseOrderView,
  ReceiptLineView,
  ReceiptView,
  SiteSummaryView,
  StockPositionView,
  StockUpdatedEvent,
  SupplierSummaryView,
} from './types';

function toIsoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function toNum(value: { toString(): string } | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value.toString());
  return Number.isFinite(parsed) ? parsed : null;
}

export class PrismaInventoryStore implements InventoryStorePort {
  constructor(private readonly prisma: PrismaClient) {}

  async findAuthAccountsByEmail(email: string): Promise<AuthUserCompanyRecord[]> {
    const user = await this.prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
      include: {
        memberships: {
          include: { company: true },
        },
      },
    });
    if (!user) return [];

    return user.memberships.map((m) => ({
      userId: user.id,
      email: user.email,
      name: user.name,
      passwordHash: user.passwordHash,
      isActive: user.isActive,
      companyId: m.companyId,
      companyName: m.company.name,
      role: m.role,
      membershipActive: m.isActive,
    }));
  }

  async verifyMembership(
    userId: string,
    companyId: string,
  ): Promise<{ role: string; isActive: boolean } | null> {
    const membership = await this.prisma.companyMembership.findUnique({
      where: {
        companyId_userId: { companyId, userId },
      },
      include: { user: { select: { isActive: true } } },
    });
    if (!membership || !membership.user.isActive) {
      return null;
    }
    return { role: membership.role, isActive: membership.isActive };
  }

  async listSites(companyId: string): Promise<SiteSummaryView[]> {
    const sites = await this.prisma.site.findMany({
      where: { companyId, isActive: true },
      orderBy: { code: 'asc' },
    });
    return sites.map((s) => ({
      id: s.id,
      companyId: s.companyId,
      code: s.code,
      name: s.name,
      siteType: s.siteType,
    }));
  }

  async listSuppliers(companyId: string): Promise<SupplierSummaryView[]> {
    const suppliers = await this.prisma.supplier.findMany({
      where: { companyId, isActive: true },
      orderBy: { name: 'asc' },
    });
    return suppliers.map((s) => ({
      id: s.id,
      companyId: s.companyId,
      supplierCode: s.supplierCode,
      name: s.name,
    }));
  }

  async searchProducts(companyId: string, search: string): Promise<ProductSearchView[]> {
    const items = await this.prisma.item.findMany({
      where: {
        companyId,
        isActive: true,
        ...(search
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { genericName: { contains: search, mode: 'insensitive' } },
                { itemCode: { contains: search, mode: 'insensitive' } },
                { barcode: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        variants: {
          where: { companyId, isActive: true },
          orderBy: { unitsPerPack: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
      take: 100,
    });

    return items.map((item) => ({
      id: item.id,
      companyId: item.companyId,
      itemCode: item.itemCode,
      name: item.name,
      genericName: item.genericName,
      barcode: item.barcode,
      schedule: item.schedule,
      baseUnit: item.baseUnit,
      manufacturer: item.manufacturer,
      isActive: item.isActive,
      variants: item.variants.map((v) => ({
        id: v.id,
        packLabel: v.packLabel,
        unitsPerPack: v.unitsPerPack,
        barcode: v.barcode,
      })),
    }));
  }

  async getStockByCompany(
    companyId: string,
    filters: { productId?: string; siteId?: string } = {},
  ): Promise<StockPositionView[]> {
    if (filters.productId) {
      const item = await this.prisma.item.findFirst({
        where: { id: filters.productId, companyId },
        select: { id: true },
      });
      if (!item) {
        throw new DomainError(404, 'Product not found', 'PRODUCT_NOT_FOUND');
      }
    }

    if (filters.siteId) {
      const site = await this.prisma.site.findFirst({
        where: { id: filters.siteId, companyId },
        select: { id: true },
      });
      if (!site) {
        throw new DomainError(404, 'Site not found', 'SITE_NOT_FOUND');
      }
    }

    const groupedMovements = await this.prisma.stockMovement.groupBy({
      by: ['itemId', 'siteId', 'batchId'],
      where: {
        companyId,
        ...(filters.productId ? { itemId: filters.productId } : {}),
        ...(filters.siteId ? { siteId: filters.siteId } : {}),
      },
      _sum: { quantityDelta: true },
    });

    if (groupedMovements.length === 0) {
      return [];
    }

    const itemIds = [...new Set(groupedMovements.map((g) => g.itemId))];
    const siteIds = [...new Set(groupedMovements.map((g) => g.siteId))];
    const batchIds = [...new Set(groupedMovements.map((g) => g.batchId))];

    const [items, sites, batches, reservations] = await Promise.all([
      this.prisma.item.findMany({ where: { companyId, id: { in: itemIds } } }),
      this.prisma.site.findMany({ where: { companyId, id: { in: siteIds } } }),
      this.prisma.batch.findMany({ where: { companyId, id: { in: batchIds } } }),
      this.prisma.stockReservation.groupBy({
        by: ['itemId', 'siteId', 'batchId'],
        where: {
          companyId,
          status: 'ACTIVE',
          itemId: { in: itemIds },
          siteId: { in: siteIds },
          batchId: { in: batchIds },
        },
        _sum: { quantityReserved: true },
      }),
    ]);

    const itemMap = new Map(items.map((i) => [i.id, i]));
    const siteMap = new Map(sites.map((s) => [s.id, s]));
    const batchMap = new Map(batches.map((b) => [b.id, b]));
    const reservedMap = new Map(
      reservations.map((r) => [
        `${r.itemId}::${r.siteId}::${r.batchId}`,
        r._sum.quantityReserved ?? 0,
      ]),
    );

    const rows: StockPositionView[] = [];
    for (const g of groupedMovements) {
      const item = itemMap.get(g.itemId);
      const site = siteMap.get(g.siteId);
      const batch = batchMap.get(g.batchId);
      if (!item || !site || !batch) continue;
      const stockOnHand = g._sum.quantityDelta ?? 0;
      const reservedQuantity = reservedMap.get(`${g.itemId}::${g.siteId}::${g.batchId}`) ?? 0;
      rows.push({
        companyId,
        itemId: item.id,
        itemCode: item.itemCode,
        itemName: item.name,
        genericName: item.genericName,
        barcode: item.barcode,
        baseUnit: item.baseUnit,
        schedule: item.schedule,
        siteId: site.id,
        siteCode: site.code,
        siteName: site.name,
        batchId: batch.id,
        batchNumber: batch.batchNumber,
        expiryDate: toIsoDate(batch.expiryDate),
        receivedAt: batch.receivedAt.toISOString(),
        costPerBaseUnit: toNum(batch.costPerBaseUnit),
        isRecalled: batch.isRecalled,
        stockOnHand,
        reservedQuantity,
        availableQuantity: stockOnHand - reservedQuantity,
        inTransitQuantity: 0,
      });
    }

    return rows.sort((a, b) =>
      `${a.itemName}:${a.expiryDate}:${a.siteCode}`.localeCompare(
        `${b.itemName}:${b.expiryDate}:${b.siteCode}`,
      ),
    );
  }

  private mapPurchaseOrder(po: any): PurchaseOrderView {
    return {
      id: po.id,
      companyId: po.companyId,
      poNumber: po.poNumber,
      supplierId: po.supplierId,
      supplierCode: po.supplier.supplierCode,
      supplierName: po.supplier.name,
      siteId: po.siteId,
      siteCode: po.site.code,
      siteName: po.site.name,
      status: po.status as PurchaseOrderStatusValue,
      notes: po.notes,
      createdBy: po.createdBy,
      createdAt: po.createdAt.toISOString(),
      lines: po.lines.map(
        (line: any): PurchaseOrderLineView => ({
          id: line.id,
          purchaseOrderId: line.purchaseOrderId,
          itemId: line.itemId,
          itemCode: line.item.itemCode,
          itemName: line.item.name,
          baseUnit: line.item.baseUnit,
          variantId: line.variantId,
          packLabel: line.packLabel,
          unitsPerPack: line.unitsPerPack,
          orderedPacks: line.orderedPacks,
          orderedBaseUnits: line.orderedBaseUnits,
          receivedBaseUnits: line.receivedBaseUnits,
          remainingBaseUnits: line.orderedBaseUnits - line.receivedBaseUnits,
          unitCostPerPack: toNum(line.unitCostPerPack),
        }),
      ),
    };
  }

  private mapReceipt(receipt: any, movements: any[]): ReceiptView {
    return {
      id: receipt.id,
      companyId: receipt.companyId,
      receiptNumber: receipt.receiptNumber,
      purchaseOrderId: receipt.purchaseOrderId,
      poNumber: receipt.purchaseOrder.poNumber,
      siteId: receipt.siteId,
      siteCode: receipt.site.code,
      siteName: receipt.site.name,
      supplierId: receipt.supplierId,
      supplierCode: receipt.supplier.supplierCode,
      supplierName: receipt.supplier.name,
      supplierInvoiceNo: receipt.supplierInvoiceNo,
      notes: receipt.notes,
      receivedBy: receipt.receivedBy,
      receivedAt: receipt.receivedAt.toISOString(),
      lines: receipt.lines.map(
        (line: any): ReceiptLineView => ({
          id: line.id,
          receiptId: line.receiptId,
          purchaseOrderLineId: line.purchaseOrderLineId,
          itemId: line.itemId,
          itemCode: line.item.itemCode,
          itemName: line.item.name,
          baseUnit: line.item.baseUnit,
          batchId: line.batchId,
          batchNumber: line.batchNumber,
          expiryDate: toIsoDate(line.expiryDate),
          packLabel: line.packLabel,
          unitsPerPack: line.unitsPerPack,
          receivedPacks: line.receivedPacks,
          quantityBaseUnits: line.quantityBaseUnits,
          costPerPack: toNum(line.costPerPack),
          costPerBaseUnit: toNum(line.costPerBaseUnit),
        }),
      ),
      movements: movements.map((m) => ({
        id: m.id,
        itemId: m.itemId,
        siteId: m.siteId,
        batchId: m.batchId,
        quantityDelta: m.quantityDelta,
        movementType: m.movementType as StockMovementType,
        performedBy: m.performedBy,
        occurredAt: m.occurredAt.toISOString(),
      })),
    };
  }

  async createPurchaseOrder(input: CreatePurchaseOrderInput): Promise<PurchaseOrderView> {
    return this.prisma.$transaction(async (tx) => {
      const [supplier, site] = await Promise.all([
        tx.supplier.findFirst({
          where: { id: input.supplierId, companyId: input.companyId, isActive: true },
        }),
        tx.site.findFirst({
          where: { id: input.siteId, companyId: input.companyId, isActive: true },
        }),
      ]);

      if (!supplier) {
        throw new DomainError(404, 'Supplier not found', 'SUPPLIER_NOT_FOUND');
      }
      if (!site) {
        throw new DomainError(404, 'Site not found', 'SITE_NOT_FOUND');
      }

      const poNumber =
        input.poNumber ?? `PO-${Date.now().toString(36).toUpperCase()}-${crypto.randomInt(100, 999)}`;

      const preparedLines = [];
      for (const rawLine of input.lines) {
        const item = await tx.item.findFirst({
          where: { id: rawLine.itemId, companyId: input.companyId, isActive: true },
        });
        if (!item) {
          throw new DomainError(404, 'Item not found', 'ITEM_NOT_FOUND');
        }

        let variantId: string | null = null;
        let unitsPerPack = rawLine.unitsPerPack;
        let packLabel = rawLine.packLabel ?? null;
        if (rawLine.variantId) {
          const variant = await tx.itemVariant.findFirst({
            where: { id: rawLine.variantId, companyId: input.companyId, itemId: item.id },
          });
          if (!variant) {
            throw new DomainError(404, 'Item variant not found', 'VARIANT_NOT_FOUND');
          }
          variantId = variant.id;
          unitsPerPack = unitsPerPack ?? variant.unitsPerPack;
          packLabel = packLabel ?? variant.packLabel;
        }

        const resolved = resolveBaseQuantityAndCosts({
          unitsPerPack,
          packs: rawLine.orderedPacks,
          baseUnits: rawLine.orderedBaseUnits,
          costPerPack: rawLine.unitCostPerPack ?? null,
          packFieldName: 'orderedPacks',
          baseFieldName: 'orderedBaseUnits',
        });

        preparedLines.push({
          companyId: input.companyId,
          itemId: item.id,
          variantId,
          packLabel,
          unitsPerPack: resolved.unitsPerPack,
          orderedPacks: resolved.packs,
          orderedBaseUnits: resolved.baseUnits,
          receivedBaseUnits: 0,
          unitCostPerPack: resolved.costPerPack,
        });
      }

      const created = await tx.purchaseOrder.create({
        data: {
          companyId: input.companyId,
          poNumber,
          supplierId: supplier.id,
          siteId: site.id,
          status: 'OPEN',
          notes: input.notes ?? null,
          createdBy: input.createdBy,
          lines: {
            create: preparedLines,
          },
        },
        include: {
          supplier: true,
          site: true,
          lines: { include: { item: true } },
        },
      });

      return this.mapPurchaseOrder(created);
    });
  }

  async listPurchaseOrders(companyId: string): Promise<PurchaseOrderView[]> {
    const rows = await this.prisma.purchaseOrder.findMany({
      where: { companyId },
      include: {
        supplier: true,
        site: true,
        lines: { include: { item: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((po) => this.mapPurchaseOrder(po));
  }

  async getPurchaseOrder(companyId: string, poId: string): Promise<PurchaseOrderView | null> {
    const po = await this.prisma.purchaseOrder.findFirst({
      where: { id: poId, companyId },
      include: {
        supplier: true,
        site: true,
        lines: { include: { item: true } },
      },
    });
    return po ? this.mapPurchaseOrder(po) : null;
  }

  async createReceipt(input: CreateReceiptInput): Promise<CreateReceiptResult> {
    return this.prisma.$transaction(async (tx) => {
      if (input.idempotencyKey) {
        const existing = await tx.receipt.findUnique({
          where: {
            companyId_idempotencyKey: {
              companyId: input.companyId,
              idempotencyKey: input.idempotencyKey,
            },
          },
          include: {
            purchaseOrder: {
              include: { supplier: true, site: true, lines: { include: { item: true } } },
            },
            site: true,
            supplier: true,
            lines: { include: { item: true } },
          },
        });
        if (existing) {
          const movements = await tx.stockMovement.findMany({
            where: {
              companyId: input.companyId,
              referenceType: 'RECEIPT',
              referenceId: existing.id,
            },
          });
          return {
            receipt: this.mapReceipt(existing, movements),
            purchaseOrder: this.mapPurchaseOrder(existing.purchaseOrder),
            emittedEvents: [],
            idempotentReplay: true,
          };
        }
      }

      // Row-level lock on purchase_orders and purchase_order_lines inside the transaction
      const lockedOrders = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM purchase_orders
        WHERE id = ${input.purchaseOrderId} AND company_id = ${input.companyId}
        FOR UPDATE
      `;
      if (lockedOrders.length === 0) {
        throw new DomainError(404, 'Purchase order not found', 'PO_NOT_FOUND');
      }

      await tx.$queryRaw`
        SELECT id FROM purchase_order_lines
        WHERE purchase_order_id = ${input.purchaseOrderId} AND company_id = ${input.companyId}
        FOR UPDATE
      `;

      const po = await tx.purchaseOrder.findUniqueOrThrow({
        where: { id: input.purchaseOrderId },
        include: {
          lines: true,
        },
      });

      if (po.status === 'CANCELLED') {
        throw new DomainError(400, 'Cannot receive against a cancelled purchase order', 'PO_CANCELLED');
      }
      if (input.allowedSiteIds && !input.allowedSiteIds.includes(po.siteId)) {
        throw new DomainError(403, 'User is not authorized to receive at this site', 'FORBIDDEN_SITE');
      }

      const lineById = new Map(po.lines.map((line) => [line.id, line]));
      const cumulativeAdds = new Map<string, number>();

      const prepared = [];
      for (const reqLine of input.lines) {
        const poLine = lineById.get(reqLine.purchaseOrderLineId);
        if (!poLine) {
          throw new DomainError(
            404,
            `Purchase order line ${reqLine.purchaseOrderLineId} not found`,
            'PO_LINE_NOT_FOUND',
          );
        }

        const resolved = resolveBaseQuantityAndCosts({
          unitsPerPack: reqLine.unitsPerPack ?? poLine.unitsPerPack,
          packs: reqLine.receivedPacks,
          baseUnits: reqLine.quantityBaseUnits,
          costPerPack: reqLine.costPerPack ?? toNum(poLine.unitCostPerPack),
          costPerBaseUnit: reqLine.costPerBaseUnit,
          packFieldName: 'receivedPacks',
          baseFieldName: 'quantityBaseUnits',
        });

        const nextAdd = (cumulativeAdds.get(poLine.id) ?? 0) + resolved.baseUnits;
        if (poLine.receivedBaseUnits + nextAdd > poLine.orderedBaseUnits) {
          const remaining = poLine.orderedBaseUnits - poLine.receivedBaseUnits;
          throw new DomainError(
            400,
            `Over-receipt not allowed for line ${poLine.id}: remaining ${remaining} base units, attempted ${nextAdd}`,
            'OVER_RECEIPT_NOT_ALLOWED',
          );
        }
        cumulativeAdds.set(poLine.id, nextAdd);

        const existingBatch = await tx.batch.findUnique({
          where: {
            companyId_itemId_batchNumber: {
              companyId: input.companyId,
              itemId: poLine.itemId,
              batchNumber: reqLine.batchNumber,
            },
          },
        });
        if (existingBatch?.isRecalled) {
          throw new DomainError(
            409,
            `Batch ${reqLine.batchNumber} is recalled and cannot be received`,
            'BATCH_RECALLED',
          );
        }

        prepared.push({
          poLine,
          batchNumber: reqLine.batchNumber,
          expiryDate: new Date(`${reqLine.expiryDate}T00:00:00.000Z`),
          packLabel: reqLine.packLabel ?? poLine.packLabel,
          unitsPerPack: resolved.unitsPerPack,
          receivedPacks: resolved.packs,
          quantityBaseUnits: resolved.baseUnits,
          costPerPack: resolved.costPerPack,
          costPerBaseUnit: resolved.costPerBaseUnit,
        });
      }

      const receiptNumber =
        input.receiptNumber ?? `GRN-${Date.now().toString(36).toUpperCase()}-${crypto.randomInt(100, 999)}`;

      const receipt = await tx.receipt.create({
        data: {
          companyId: input.companyId,
          receiptNumber,
          purchaseOrderId: po.id,
          siteId: po.siteId,
          supplierId: po.supplierId,
          supplierInvoiceNo: input.supplierInvoiceNo ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          notes: input.notes ?? null,
          receivedBy: input.receivedBy,
        },
      });

      const createdMovements = [];
      const emittedEvents: StockUpdatedEvent[] = [];

      for (const entry of prepared) {
        const batch = await tx.batch.upsert({
          where: {
            companyId_itemId_batchNumber: {
              companyId: input.companyId,
              itemId: entry.poLine.itemId,
              batchNumber: entry.batchNumber,
            },
          },
          update: {
            expiryDate: entry.expiryDate,
            ...(entry.costPerBaseUnit !== null ? { costPerBaseUnit: entry.costPerBaseUnit } : {}),
          },
          create: {
            companyId: input.companyId,
            itemId: entry.poLine.itemId,
            batchNumber: entry.batchNumber,
            expiryDate: entry.expiryDate,
            costPerBaseUnit: entry.costPerBaseUnit,
          },
        });

        const receiptLine = await tx.receiptLine.create({
          data: {
            companyId: input.companyId,
            receiptId: receipt.id,
            purchaseOrderLineId: entry.poLine.id,
            itemId: entry.poLine.itemId,
            batchId: batch.id,
            batchNumber: entry.batchNumber,
            expiryDate: entry.expiryDate,
            packLabel: entry.packLabel,
            unitsPerPack: entry.unitsPerPack,
            receivedPacks: entry.receivedPacks,
            quantityBaseUnits: entry.quantityBaseUnits,
            costPerPack: entry.costPerPack,
            costPerBaseUnit: entry.costPerBaseUnit,
          },
        });

        await tx.purchaseOrderLine.update({
          where: { id: entry.poLine.id },
          data: {
            receivedBaseUnits: { increment: entry.quantityBaseUnits },
          },
        });

        const movement = await tx.stockMovement.create({
          data: {
            companyId: input.companyId,
            itemId: entry.poLine.itemId,
            siteId: po.siteId,
            batchId: batch.id,
            quantityDelta: entry.quantityBaseUnits,
            movementType: 'RECEIPT',
            referenceType: 'RECEIPT',
            referenceId: receipt.id,
            performedBy: input.receivedBy,
            idempotencyKey: input.idempotencyKey
              ? `${input.idempotencyKey}:${receiptLine.id}`
              : null,
          },
        });
        createdMovements.push(movement);

        emittedEvents.push({
          event: 'stock:updated',
          companyId: input.companyId,
          siteId: po.siteId,
          itemId: entry.poLine.itemId,
          batchId: batch.id,
          quantityDelta: entry.quantityBaseUnits,
          movementType: 'RECEIPT',
          referenceType: 'RECEIPT',
          referenceId: receipt.id,
          occurredAt: movement.occurredAt.toISOString(),
        });
      }

      const updatedLines = await tx.purchaseOrderLine.findMany({
        where: { purchaseOrderId: po.id },
      });
      const allComplete = updatedLines.every(
        (line) => line.receivedBaseUnits === line.orderedBaseUnits,
      );
      await tx.purchaseOrder.update({
        where: { id: po.id },
        data: { status: allComplete ? 'RECEIVED' : 'PARTIALLY_RECEIVED' },
      });

      const [fullReceipt, fullPo] = await Promise.all([
        tx.receipt.findUniqueOrThrow({
          where: { id: receipt.id },
          include: {
            purchaseOrder: true,
            site: true,
            supplier: true,
            lines: { include: { item: true } },
          },
        }),
        tx.purchaseOrder.findUniqueOrThrow({
          where: { id: po.id },
          include: {
            supplier: true,
            site: true,
            lines: { include: { item: true } },
          },
        }),
      ]);

      return {
        receipt: this.mapReceipt(fullReceipt, createdMovements),
        purchaseOrder: this.mapPurchaseOrder(fullPo),
        emittedEvents,
        idempotentReplay: false,
      };
    });
  }

  async listReceipts(companyId: string): Promise<ReceiptView[]> {
    const receipts = await this.prisma.receipt.findMany({
      where: { companyId },
      include: {
        purchaseOrder: true,
        site: true,
        supplier: true,
        lines: { include: { item: true } },
      },
      orderBy: { receivedAt: 'desc' },
    });

    if (receipts.length === 0) return [];
    const movements = await this.prisma.stockMovement.findMany({
      where: {
        companyId,
        referenceType: 'RECEIPT',
        referenceId: { in: receipts.map((r) => r.id) },
      },
    });
    const byReceipt = new Map<string, any[]>();
    for (const m of movements) {
      if (!m.referenceId) continue;
      const list = byReceipt.get(m.referenceId) ?? [];
      list.push(m);
      byReceipt.set(m.referenceId, list);
    }

    return receipts.map((r) => this.mapReceipt(r, byReceipt.get(r.id) ?? []));
  }

  async getReceipt(companyId: string, receiptId: string): Promise<ReceiptView | null> {
    const receipt = await this.prisma.receipt.findFirst({
      where: { id: receiptId, companyId },
      include: {
        purchaseOrder: true,
        site: true,
        supplier: true,
        lines: { include: { item: true } },
      },
    });
    if (!receipt) return null;
    const movements = await this.prisma.stockMovement.findMany({
      where: {
        companyId,
        referenceType: 'RECEIPT',
        referenceId: receipt.id,
      },
    });
    return this.mapReceipt(receipt, movements);
  }
}
