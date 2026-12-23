import { StockMovementType } from '../../../generated/prisma/client';
import { hashPassword } from '../../lib/auth';
import { CompanyLockManager } from '../data-loader/companyLock';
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
import { resolveBaseQuantityAndCosts } from '../receiving/validation';

interface MemCompany {
  id: string;
  name: string;
}

interface MemSite {
  id: string;
  companyId: string;
  code: string;
  name: string;
  siteType: 'PHARMACY' | 'WAREHOUSE' | 'OTHER';
  isActive: boolean;
}

interface MemUser {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  isActive: boolean;
}

interface MemMembership {
  companyId: string;
  userId: string;
  role: string;
  isActive: boolean;
  siteIds?: string[];
}

interface MemSupplier {
  id: string;
  companyId: string;
  supplierCode: string;
  name: string;
  isActive: boolean;
}

interface MemItem {
  id: string;
  companyId: string;
  itemCode: string;
  name: string;
  genericName: string | null;
  barcode: string | null;
  schedule: string | null;
  baseUnit: string;
  manufacturer: string | null;
  isActive: boolean;
}

interface MemVariant {
  id: string;
  companyId: string;
  itemId: string;
  packLabel: string;
  unitsPerPack: number;
  barcode: string | null;
}

interface MemBatch {
  id: string;
  companyId: string;
  itemId: string;
  batchNumber: string;
  expiryDate: string;
  receivedAt: string;
  costPerBaseUnit: number | null;
  isRecalled: boolean;
}

interface MemMovement {
  id: string;
  companyId: string;
  itemId: string;
  siteId: string;
  batchId: string;
  quantityDelta: number;
  movementType: StockMovementType;
  referenceType: string | null;
  referenceId: string | null;
  performedBy: string | null;
  idempotencyKey: string | null;
  occurredAt: string;
}

interface MemPurchaseOrderLine {
  id: string;
  companyId: string;
  purchaseOrderId: string;
  itemId: string;
  variantId: string | null;
  packLabel: string | null;
  unitsPerPack: number;
  orderedPacks: number | null;
  orderedBaseUnits: number;
  receivedBaseUnits: number;
  unitCostPerPack: number | null;
}

interface MemPurchaseOrder {
  id: string;
  companyId: string;
  poNumber: string;
  supplierId: string;
  siteId: string;
  status: PurchaseOrderStatusValue;
  notes: string | null;
  createdBy: string;
  createdAt: string;
  lines: MemPurchaseOrderLine[];
}

interface MemReceipt {
  id: string;
  companyId: string;
  receiptNumber: string;
  purchaseOrderId: string;
  siteId: string;
  supplierId: string;
  supplierInvoiceNo: string | null;
  idempotencyKey: string | null;
  notes: string | null;
  receivedBy: string;
  receivedAt: string;
  lines: ReceiptLineView[];
  movements: ReceiptView['movements'];
}

export class InMemoryInventoryStore implements InventoryStorePort {
  private seq = 1;
  private readonly locks = new CompanyLockManager();
  private readonly companies = new Map<string, MemCompany>();
  private readonly sites = new Map<string, MemSite>();
  private readonly users = new Map<string, MemUser>();
  private readonly memberships = new Map<string, MemMembership>();
  private readonly suppliers = new Map<string, MemSupplier>();
  private readonly items = new Map<string, MemItem>();
  private readonly variants = new Map<string, MemVariant>();
  private readonly batches = new Map<string, MemBatch>();
  private readonly movements: MemMovement[] = [];
  private readonly purchaseOrders = new Map<string, MemPurchaseOrder>();
  private readonly receipts = new Map<string, MemReceipt>();

  private nextId(prefix: string): string {
    return `${prefix}_${this.seq++}`;
  }

  seedCompany(input: { id?: string; name: string }): MemCompany {
    const id = input.id ?? this.nextId('comp');
    const company: MemCompany = { id, name: input.name };
    this.companies.set(id, company);
    return company;
  }

  seedSite(input: {
    id?: string;
    companyId: string;
    code: string;
    name: string;
    siteType?: 'PHARMACY' | 'WAREHOUSE' | 'OTHER';
    isActive?: boolean;
  }): MemSite {
    const id = input.id ?? this.nextId('site');
    const site: MemSite = {
      id,
      companyId: input.companyId,
      code: input.code,
      name: input.name,
      siteType: input.siteType ?? 'WAREHOUSE',
      isActive: input.isActive ?? true,
    };
    this.sites.set(id, site);
    return site;
  }

  seedUserWithMembership(input: {
    userId?: string;
    email: string;
    name: string;
    password: string;
    companyId: string;
    role: string;
    isActive?: boolean;
    membershipActive?: boolean;
    siteIds?: string[];
  }): { userId: string; email: string; companyId: string; role: string } {
    const email = input.email.trim().toLowerCase();
    let existing = [...this.users.values()].find((u) => u.email === email);
    if (!existing) {
      existing = {
        id: input.userId ?? this.nextId('usr'),
        email,
        name: input.name,
        passwordHash: hashPassword(input.password),
        isActive: input.isActive ?? true,
      };
      this.users.set(existing.id, existing);
    }

    const membershipKey = `${input.companyId}::${existing.id}`;
    this.memberships.set(membershipKey, {
      companyId: input.companyId,
      userId: existing.id,
      role: input.role,
      isActive: input.membershipActive ?? true,
      siteIds: input.siteIds,
    });

    return {
      userId: existing.id,
      email: existing.email,
      companyId: input.companyId,
      role: input.role,
    };
  }

  seedSupplier(input: {
    id?: string;
    companyId: string;
    supplierCode: string;
    name: string;
  }): MemSupplier {
    const id = input.id ?? this.nextId('sup');
    const supplier: MemSupplier = {
      id,
      companyId: input.companyId,
      supplierCode: input.supplierCode,
      name: input.name,
      isActive: true,
    };
    this.suppliers.set(id, supplier);
    return supplier;
  }

  seedItem(input: {
    id?: string;
    companyId: string;
    itemCode: string;
    name: string;
    genericName?: string | null;
    barcode?: string | null;
    schedule?: string | null;
    baseUnit?: string;
    manufacturer?: string | null;
    isActive?: boolean;
  }): MemItem {
    const id = input.id ?? this.nextId('item');
    const item: MemItem = {
      id,
      companyId: input.companyId,
      itemCode: input.itemCode,
      name: input.name,
      genericName: input.genericName ?? null,
      barcode: input.barcode ?? null,
      schedule: input.schedule ?? null,
      baseUnit: input.baseUnit ?? 'TABLET',
      manufacturer: input.manufacturer ?? null,
      isActive: input.isActive ?? true,
    };
    this.items.set(id, item);
    return item;
  }

  seedVariant(input: {
    id?: string;
    companyId: string;
    itemId: string;
    packLabel: string;
    unitsPerPack: number;
    barcode?: string | null;
  }): MemVariant {
    const id = input.id ?? this.nextId('var');
    const variant: MemVariant = {
      id,
      companyId: input.companyId,
      itemId: input.itemId,
      packLabel: input.packLabel,
      unitsPerPack: input.unitsPerPack,
      barcode: input.barcode ?? null,
    };
    this.variants.set(id, variant);
    return variant;
  }

  seedOpeningStock(input: {
    companyId: string;
    itemId: string;
    siteId: string;
    batchNumber: string;
    expiryDate: string;
    quantityBaseUnits: number;
    costPerBaseUnit?: number | null;
    performedBy?: string | null;
    isRecalled?: boolean;
  }): { batchId: string; movementId: string } {
    let batch = [...this.batches.values()].find(
      (b) =>
        b.companyId === input.companyId &&
        b.itemId === input.itemId &&
        b.batchNumber === input.batchNumber,
    );
    if (!batch) {
      batch = {
        id: this.nextId('bat'),
        companyId: input.companyId,
        itemId: input.itemId,
        batchNumber: input.batchNumber,
        expiryDate: input.expiryDate,
        receivedAt: new Date().toISOString(),
        costPerBaseUnit: input.costPerBaseUnit ?? null,
        isRecalled: input.isRecalled ?? false,
      };
      this.batches.set(batch.id, batch);
    }
    const movement: MemMovement = {
      id: this.nextId('mov'),
      companyId: input.companyId,
      itemId: input.itemId,
      siteId: input.siteId,
      batchId: batch.id,
      quantityDelta: input.quantityBaseUnits,
      movementType: 'OPENING_STOCK',
      referenceType: 'SEED',
      referenceId: null,
      performedBy: input.performedBy ?? null,
      idempotencyKey: null,
      occurredAt: new Date().toISOString(),
    };
    this.movements.push(movement);
    return { batchId: batch.id, movementId: movement.id };
  }

  async findAuthAccountsByEmail(email: string): Promise<AuthUserCompanyRecord[]> {
    const normalized = email.trim().toLowerCase();
    const user = [...this.users.values()].find((u) => u.email === normalized);
    if (!user) {
      return [];
    }

    const records: AuthUserCompanyRecord[] = [];
    for (const membership of this.memberships.values()) {
      if (membership.userId !== user.id) continue;
      const company = this.companies.get(membership.companyId);
      if (!company) continue;
      records.push({
        userId: user.id,
        email: user.email,
        name: user.name,
        passwordHash: user.passwordHash,
        isActive: user.isActive,
        companyId: company.id,
        companyName: company.name,
        role: membership.role,
        membershipActive: membership.isActive,
        siteIds: membership.siteIds,
      });
    }
    return records;
  }

  async verifyMembership(
    userId: string,
    companyId: string,
  ): Promise<{ role: string; isActive: boolean; siteIds?: string[] } | null> {
    const user = this.users.get(userId);
    const membership = this.memberships.get(`${companyId}::${userId}`);
    if (!user || !user.isActive || !membership) {
      return null;
    }
    return {
      role: membership.role,
      isActive: membership.isActive,
      siteIds: membership.siteIds,
    };
  }

  async listSites(companyId: string): Promise<SiteSummaryView[]> {
    return [...this.sites.values()]
      .filter((s) => s.companyId === companyId && s.isActive)
      .map((s) => ({
        id: s.id,
        companyId: s.companyId,
        code: s.code,
        name: s.name,
        siteType: s.siteType,
      }))
      .sort((a, b) => a.code.localeCompare(b.code));
  }

  async listSuppliers(companyId: string): Promise<SupplierSummaryView[]> {
    return [...this.suppliers.values()]
      .filter((s) => s.companyId === companyId && s.isActive)
      .map((s) => ({
        id: s.id,
        companyId: s.companyId,
        supplierCode: s.supplierCode,
        name: s.name,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  seedDefaultGreenkettlePreview(): void {
    if (this.companies.has('greenkettle')) return;
    this.seedCompany({ id: 'greenkettle', name: 'Greenkettle Pharmacy Group' });
    const wh = this.seedSite({
      id: 'gk-wh',
      companyId: 'greenkettle',
      code: 'WH',
      name: 'Satpur Central Warehouse (WH)',
      siteType: 'WAREHOUSE',
    });
    this.seedSite({
      id: 'gk-s01',
      companyId: 'greenkettle',
      code: 'S01',
      name: 'College Road Store (S01)',
      siteType: 'PHARMACY',
    });
    this.seedUserWithMembership({
      userId: 'pratik.singh',
      email: 'pratik.singh@greenkettle.local',
      name: 'Pratik Singh',
      password: 'PreviewOnly#2026',
      companyId: 'greenkettle',
      role: 'WAREHOUSE_MANAGER',
    });
    const cipla = this.seedSupplier({
      id: 'gk-sup-cipla',
      companyId: 'greenkettle',
      supplierCode: 'CIPLA',
      name: 'Cipla Distributors Nashik',
    });
    const sun = this.seedSupplier({
      id: 'gk-sup-sun',
      companyId: 'greenkettle',
      supplierCode: 'SUN',
      name: 'Sun Pharma Wholesalers',
    });
    const para = this.seedItem({
      id: 'gk-item-para',
      companyId: 'greenkettle',
      itemCode: 'GK-PARA-500',
      name: 'Paracetamol 500mg Tablet',
      genericName: 'Paracetamol',
      barcode: '8901234500017',
      baseUnit: 'TABLET',
      manufacturer: 'Cipla',
    });
    const amox = this.seedItem({
      id: 'gk-item-amox',
      companyId: 'greenkettle',
      itemCode: 'GK-AMOX-500',
      name: 'Amoxicillin 500mg Capsule',
      genericName: 'Amoxicillin',
      barcode: '8901234500154',
      schedule: 'SCHEDULE_H',
      baseUnit: 'CAPSULE',
      manufacturer: 'Sun Pharma',
    });
    this.seedVariant({
      id: 'gk-var-para-10',
      companyId: 'greenkettle',
      itemId: para.id,
      packLabel: 'Strip of 10',
      unitsPerPack: 10,
    });
    this.seedVariant({
      id: 'gk-var-amox-10',
      companyId: 'greenkettle',
      itemId: amox.id,
      packLabel: 'Strip of 10',
      unitsPerPack: 10,
    });
    this.seedOpeningStock({
      companyId: 'greenkettle',
      itemId: para.id,
      siteId: wh.id,
      batchNumber: 'OPEN-PARA-27',
      expiryDate: '2027-03-31',
      quantityBaseUnits: 200,
      costPerBaseUnit: 0.92,
      performedBy: 'pratik.singh',
    });
    void sun;
    void cipla;
  }

  async searchProducts(companyId: string, search: string): Promise<ProductSearchView[]> {
    const needle = search.trim().toLowerCase();
    const results: ProductSearchView[] = [];
    for (const item of this.items.values()) {
      if (item.companyId !== companyId || !item.isActive) continue;
      if (needle) {
        const hay = [item.name, item.genericName ?? '', item.itemCode, item.barcode ?? '']
          .join(' ')
          .toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      const variants = [...this.variants.values()]
        .filter((v) => v.companyId === companyId && v.itemId === item.id)
        .map((v) => ({
          id: v.id,
          packLabel: v.packLabel,
          unitsPerPack: v.unitsPerPack,
          barcode: v.barcode,
        }));
      results.push({ ...item, variants });
    }
    return results.sort((a, b) => a.name.localeCompare(b.name));
  }

  async getStockByCompany(
    companyId: string,
    filters: { productId?: string; siteId?: string } = {},
  ): Promise<StockPositionView[]> {
    if (filters.productId) {
      const targetItem = this.items.get(filters.productId);
      if (!targetItem || targetItem.companyId !== companyId) {
        throw new DomainError(404, 'Product not found', 'PRODUCT_NOT_FOUND');
      }
    }
    if (filters.siteId) {
      const targetSite = this.sites.get(filters.siteId);
      if (!targetSite || targetSite.companyId !== companyId) {
        throw new DomainError(404, 'Site not found', 'SITE_NOT_FOUND');
      }
    }

    const grouped = new Map<string, { itemId: string; siteId: string; batchId: string; qty: number }>();
    for (const movement of this.movements) {
      if (movement.companyId !== companyId) continue;
      if (filters.productId && movement.itemId !== filters.productId) continue;
      if (filters.siteId && movement.siteId !== filters.siteId) continue;

      const key = `${movement.itemId}::${movement.siteId}::${movement.batchId}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.qty += movement.quantityDelta;
      } else {
        grouped.set(key, {
          itemId: movement.itemId,
          siteId: movement.siteId,
          batchId: movement.batchId,
          qty: movement.quantityDelta,
        });
      }
    }

    const positions: StockPositionView[] = [];
    for (const entry of grouped.values()) {
      const item = this.items.get(entry.itemId);
      const site = this.sites.get(entry.siteId);
      const batch = this.batches.get(entry.batchId);
      if (!item || !site || !batch) continue;
      positions.push({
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
        expiryDate: batch.expiryDate,
        receivedAt: batch.receivedAt,
        costPerBaseUnit: batch.costPerBaseUnit,
        isRecalled: batch.isRecalled,
        stockOnHand: entry.qty,
        reservedQuantity: 0,
        availableQuantity: entry.qty,
        inTransitQuantity: 0,
      });
    }

    return positions.sort((a, b) =>
      `${a.itemName}:${a.expiryDate}:${a.siteCode}`.localeCompare(
        `${b.itemName}:${b.expiryDate}:${b.siteCode}`,
      ),
    );
  }

  private toPurchaseOrderView(po: MemPurchaseOrder): PurchaseOrderView {
    const supplier = this.suppliers.get(po.supplierId)!;
    const site = this.sites.get(po.siteId)!;
    const lines: PurchaseOrderLineView[] = po.lines.map((line) => {
      const item = this.items.get(line.itemId)!;
      return {
        id: line.id,
        purchaseOrderId: po.id,
        itemId: item.id,
        itemCode: item.itemCode,
        itemName: item.name,
        baseUnit: item.baseUnit,
        variantId: line.variantId,
        packLabel: line.packLabel,
        unitsPerPack: line.unitsPerPack,
        orderedPacks: line.orderedPacks,
        orderedBaseUnits: line.orderedBaseUnits,
        receivedBaseUnits: line.receivedBaseUnits,
        remainingBaseUnits: line.orderedBaseUnits - line.receivedBaseUnits,
        unitCostPerPack: line.unitCostPerPack,
      };
    });

    return {
      id: po.id,
      companyId: po.companyId,
      poNumber: po.poNumber,
      supplierId: supplier.id,
      supplierCode: supplier.supplierCode,
      supplierName: supplier.name,
      siteId: site.id,
      siteCode: site.code,
      siteName: site.name,
      status: po.status,
      notes: po.notes,
      createdBy: po.createdBy,
      createdAt: po.createdAt,
      lines,
    };
  }

  private toReceiptView(receipt: MemReceipt): ReceiptView {
    const po = this.purchaseOrders.get(receipt.purchaseOrderId)!;
    const site = this.sites.get(receipt.siteId)!;
    const supplier = this.suppliers.get(receipt.supplierId)!;
    return {
      id: receipt.id,
      companyId: receipt.companyId,
      receiptNumber: receipt.receiptNumber,
      purchaseOrderId: po.id,
      poNumber: po.poNumber,
      siteId: site.id,
      siteCode: site.code,
      siteName: site.name,
      supplierId: supplier.id,
      supplierCode: supplier.supplierCode,
      supplierName: supplier.name,
      supplierInvoiceNo: receipt.supplierInvoiceNo,
      notes: receipt.notes,
      receivedBy: receipt.receivedBy,
      receivedAt: receipt.receivedAt,
      lines: receipt.lines,
      movements: receipt.movements,
    };
  }

  async createPurchaseOrder(input: CreatePurchaseOrderInput): Promise<PurchaseOrderView> {
    const supplier = this.suppliers.get(input.supplierId);
    if (!supplier || supplier.companyId !== input.companyId || !supplier.isActive) {
      throw new DomainError(404, 'Supplier not found', 'SUPPLIER_NOT_FOUND');
    }
    const site = this.sites.get(input.siteId);
    if (!site || site.companyId !== input.companyId || !site.isActive) {
      throw new DomainError(404, 'Site not found', 'SITE_NOT_FOUND');
    }

    const poNumber =
      input.poNumber ?? `PO-${String(this.purchaseOrders.size + 1).padStart(4, '0')}`;
    const duplicatePo = [...this.purchaseOrders.values()].find(
      (p) => p.companyId === input.companyId && p.poNumber === poNumber,
    );
    if (duplicatePo) {
      throw new DomainError(409, `Purchase order ${poNumber} already exists`, 'DUPLICATE_PO');
    }

    const poId = this.nextId('po');
    const lines: MemPurchaseOrderLine[] = input.lines.map((rawLine) => {
      const item = this.items.get(rawLine.itemId);
      if (!item || item.companyId !== input.companyId || !item.isActive) {
        throw new DomainError(404, 'Item not found', 'ITEM_NOT_FOUND');
      }

      let unitsPerPack = rawLine.unitsPerPack;
      let packLabel = rawLine.packLabel ?? null;
      let variantId: string | null = null;
      if (rawLine.variantId) {
        const variant = this.variants.get(rawLine.variantId);
        if (!variant || variant.companyId !== input.companyId || variant.itemId !== item.id) {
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

      return {
        id: this.nextId('pol'),
        companyId: input.companyId,
        purchaseOrderId: poId,
        itemId: item.id,
        variantId,
        packLabel,
        unitsPerPack: resolved.unitsPerPack,
        orderedPacks: resolved.packs,
        orderedBaseUnits: resolved.baseUnits,
        receivedBaseUnits: 0,
        unitCostPerPack: resolved.costPerPack,
      };
    });

    const po: MemPurchaseOrder = {
      id: poId,
      companyId: input.companyId,
      poNumber,
      supplierId: supplier.id,
      siteId: site.id,
      status: 'OPEN',
      notes: input.notes ?? null,
      createdBy: input.createdBy,
      createdAt: new Date().toISOString(),
      lines,
    };
    this.purchaseOrders.set(po.id, po);
    return this.toPurchaseOrderView(po);
  }

  async listPurchaseOrders(companyId: string): Promise<PurchaseOrderView[]> {
    return [...this.purchaseOrders.values()]
      .filter((po) => po.companyId === companyId)
      .reverse()
      .map((po) => this.toPurchaseOrderView(po));
  }

  async getPurchaseOrder(companyId: string, poId: string): Promise<PurchaseOrderView | null> {
    const po = this.purchaseOrders.get(poId);
    if (!po || po.companyId !== companyId) {
      return null;
    }
    return this.toPurchaseOrderView(po);
  }

  async createReceipt(input: CreateReceiptInput): Promise<CreateReceiptResult> {
    // Acquire PO-scoped lock (mimics PostgreSQL SELECT ... FOR UPDATE row locking inside prisma.$transaction)
    const release = await this.locks.acquire(`po:${input.companyId}:${input.purchaseOrderId}`);
    try {
      if (input.idempotencyKey) {
        const existing = [...this.receipts.values()].find(
          (r) =>
            r.companyId === input.companyId && r.idempotencyKey === input.idempotencyKey,
        );
        if (existing) {
          const existingPo = this.purchaseOrders.get(existing.purchaseOrderId)!;
          return {
            receipt: this.toReceiptView(existing),
            purchaseOrder: this.toPurchaseOrderView(existingPo),
            emittedEvents: [],
            idempotentReplay: true,
          };
        }
      }

      const po = this.purchaseOrders.get(input.purchaseOrderId);
      if (!po || po.companyId !== input.companyId) {
        throw new DomainError(404, 'Purchase order not found', 'PO_NOT_FOUND');
      }
      if (po.status === 'CANCELLED') {
        throw new DomainError(400, 'Cannot receive against a cancelled purchase order', 'PO_CANCELLED');
      }
      if (input.allowedSiteIds && !input.allowedSiteIds.includes(po.siteId)) {
        throw new DomainError(403, 'User is not authorized to receive at this site', 'FORBIDDEN_SITE');
      }

      const lineById = new Map(po.lines.map((line) => [line.id, line]));
      const cumulativeLineAdds = new Map<string, number>();

      // Validate all lines atomically BEFORE applying any state changes
      const prepared: Array<{
        poLine: MemPurchaseOrderLine;
        batchNumber: string;
        expiryDate: string;
        packLabel: string | null;
        unitsPerPack: number;
        receivedPacks: number | null;
        quantityBaseUnits: number;
        costPerPack: number | null;
        costPerBaseUnit: number | null;
      }> = [];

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
          costPerPack: reqLine.costPerPack ?? poLine.unitCostPerPack,
          costPerBaseUnit: reqLine.costPerBaseUnit,
          packFieldName: 'receivedPacks',
          baseFieldName: 'quantityBaseUnits',
        });

        const pendingAdd = (cumulativeLineAdds.get(poLine.id) ?? 0) + resolved.baseUnits;
        if (poLine.receivedBaseUnits + pendingAdd > poLine.orderedBaseUnits) {
          const remaining = poLine.orderedBaseUnits - poLine.receivedBaseUnits;
          throw new DomainError(
            400,
            `Over-receipt not allowed for line ${poLine.id}: remaining ${remaining} base units, attempted ${pendingAdd}`,
            'OVER_RECEIPT_NOT_ALLOWED',
          );
        }
        cumulativeLineAdds.set(poLine.id, pendingAdd);

        const existingBatch = [...this.batches.values()].find(
          (b) =>
            b.companyId === input.companyId &&
            b.itemId === poLine.itemId &&
            b.batchNumber === reqLine.batchNumber,
        );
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
          expiryDate: reqLine.expiryDate,
          packLabel: reqLine.packLabel ?? poLine.packLabel,
          unitsPerPack: resolved.unitsPerPack,
          receivedPacks: resolved.packs,
          quantityBaseUnits: resolved.baseUnits,
          costPerPack: resolved.costPerPack,
          costPerBaseUnit: resolved.costPerBaseUnit,
        });
      }

      const receiptId = this.nextId('rcp');
      const receiptNumber =
        input.receiptNumber ?? `GRN-${String(this.receipts.size + 1).padStart(4, '0')}`;
      const nowIso = new Date().toISOString();

      const receiptLines: ReceiptLineView[] = [];
      const createdMovements: MemMovement[] = [];
      const emittedEvents: StockUpdatedEvent[] = [];

      for (const entry of prepared) {
        let batch = [...this.batches.values()].find(
          (b) =>
            b.companyId === input.companyId &&
            b.itemId === entry.poLine.itemId &&
            b.batchNumber === entry.batchNumber,
        );
        if (!batch) {
          batch = {
            id: this.nextId('bat'),
            companyId: input.companyId,
            itemId: entry.poLine.itemId,
            batchNumber: entry.batchNumber,
            expiryDate: entry.expiryDate,
            receivedAt: nowIso,
            costPerBaseUnit: entry.costPerBaseUnit,
            isRecalled: false,
          };
          this.batches.set(batch.id, batch);
        } else {
          batch.expiryDate = entry.expiryDate;
          if (entry.costPerBaseUnit !== null) {
            batch.costPerBaseUnit = entry.costPerBaseUnit;
          }
        }

        entry.poLine.receivedBaseUnits += entry.quantityBaseUnits;

        const item = this.items.get(entry.poLine.itemId)!;
        const receiptLineId = this.nextId('rcpl');
        receiptLines.push({
          id: receiptLineId,
          receiptId,
          purchaseOrderLineId: entry.poLine.id,
          itemId: item.id,
          itemCode: item.itemCode,
          itemName: item.name,
          baseUnit: item.baseUnit,
          batchId: batch.id,
          batchNumber: batch.batchNumber,
          expiryDate: batch.expiryDate,
          packLabel: entry.packLabel,
          unitsPerPack: entry.unitsPerPack,
          receivedPacks: entry.receivedPacks,
          quantityBaseUnits: entry.quantityBaseUnits,
          costPerPack: entry.costPerPack,
          costPerBaseUnit: entry.costPerBaseUnit,
        });

        const movement: MemMovement = {
          id: this.nextId('mov'),
          companyId: input.companyId,
          itemId: item.id,
          siteId: po.siteId,
          batchId: batch.id,
          quantityDelta: entry.quantityBaseUnits,
          movementType: 'RECEIPT',
          referenceType: 'RECEIPT',
          referenceId: receiptId,
          performedBy: input.receivedBy,
          idempotencyKey: input.idempotencyKey
            ? `${input.idempotencyKey}:${receiptLineId}`
            : null,
          occurredAt: nowIso,
        };
        this.movements.push(movement);
        createdMovements.push(movement);

        emittedEvents.push({
          event: 'stock:updated',
          companyId: input.companyId,
          siteId: po.siteId,
          itemId: item.id,
          batchId: batch.id,
          quantityDelta: entry.quantityBaseUnits,
          movementType: 'RECEIPT',
          referenceType: 'RECEIPT',
          referenceId: receiptId,
          occurredAt: nowIso,
        });
      }

      const allComplete = po.lines.every(
        (line) => line.receivedBaseUnits === line.orderedBaseUnits,
      );
      po.status = allComplete ? 'RECEIVED' : 'PARTIALLY_RECEIVED';

      const receipt: MemReceipt = {
        id: receiptId,
        companyId: input.companyId,
        receiptNumber,
        purchaseOrderId: po.id,
        siteId: po.siteId,
        supplierId: po.supplierId,
        supplierInvoiceNo: input.supplierInvoiceNo ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        notes: input.notes ?? null,
        receivedBy: input.receivedBy,
        receivedAt: nowIso,
        lines: receiptLines,
        movements: createdMovements.map((m) => ({
          id: m.id,
          itemId: m.itemId,
          siteId: m.siteId,
          batchId: m.batchId,
          quantityDelta: m.quantityDelta,
          movementType: m.movementType,
          performedBy: m.performedBy,
          occurredAt: m.occurredAt,
        })),
      };
      this.receipts.set(receipt.id, receipt);

      return {
        receipt: this.toReceiptView(receipt),
        purchaseOrder: this.toPurchaseOrderView(po),
        emittedEvents,
        idempotentReplay: false,
      };
    } finally {
      release();
    }
  }

  async listReceipts(companyId: string): Promise<ReceiptView[]> {
    return [...this.receipts.values()]
      .filter((r) => r.companyId === companyId)
      .reverse()
      .map((r) => this.toReceiptView(r));
  }

  async getReceipt(companyId: string, receiptId: string): Promise<ReceiptView | null> {
    const receipt = this.receipts.get(receiptId);
    if (!receipt || receipt.companyId !== companyId) {
      return null;
    }
    return this.toReceiptView(receipt);
  }
}
