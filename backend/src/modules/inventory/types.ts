import { StockMovementType } from '../../../generated/prisma/client';

export class DomainError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code = 'DOMAIN_ERROR',
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

export interface StockUpdatedEvent {
  event: 'stock:updated';
  companyId: string;
  siteId: string;
  itemId: string;
  batchId: string;
  quantityDelta: number;
  movementType: StockMovementType;
  referenceType: string;
  referenceId: string;
  occurredAt: string;
}

export type StockUpdateListener = (event: StockUpdatedEvent) => void | Promise<void>;

export interface AuthUserCompanyRecord {
  userId: string;
  email: string;
  name: string;
  passwordHash: string;
  isActive: boolean;
  companyId: string;
  companyName: string;
  role: string;
  membershipActive: boolean;
  siteIds?: string[];
}

export interface ProductVariantView {
  id: string;
  packLabel: string;
  unitsPerPack: number;
  barcode: string | null;
}

export interface ProductSearchView {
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
  variants: ProductVariantView[];
}

export interface StockPositionView {
  companyId: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  genericName: string | null;
  barcode: string | null;
  baseUnit: string;
  schedule: string | null;
  siteId: string;
  siteCode: string;
  siteName: string;
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  receivedAt: string;
  costPerBaseUnit: number | null;
  isRecalled: boolean;
  stockOnHand: number;
  reservedQuantity: number;
  availableQuantity: number;
  inTransitQuantity: number;
}

export type PurchaseOrderStatusValue =
  | 'OPEN'
  | 'PARTIALLY_RECEIVED'
  | 'RECEIVED'
  | 'CANCELLED';

export interface PurchaseOrderLineView {
  id: string;
  purchaseOrderId: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  baseUnit: string;
  variantId: string | null;
  packLabel: string | null;
  unitsPerPack: number;
  orderedPacks: number | null;
  orderedBaseUnits: number;
  receivedBaseUnits: number;
  remainingBaseUnits: number;
  unitCostPerPack: number | null;
}

export interface PurchaseOrderView {
  id: string;
  companyId: string;
  poNumber: string;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  siteId: string;
  siteCode: string;
  siteName: string;
  status: PurchaseOrderStatusValue;
  notes: string | null;
  createdBy: string;
  createdAt: string;
  lines: PurchaseOrderLineView[];
}

export interface ReceiptLineView {
  id: string;
  receiptId: string;
  purchaseOrderLineId: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  baseUnit: string;
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  packLabel: string | null;
  unitsPerPack: number;
  receivedPacks: number | null;
  quantityBaseUnits: number;
  costPerPack: number | null;
  costPerBaseUnit: number | null;
}

export interface ReceiptView {
  id: string;
  companyId: string;
  receiptNumber: string;
  purchaseOrderId: string;
  poNumber: string;
  siteId: string;
  siteCode: string;
  siteName: string;
  supplierId: string;
  supplierCode: string;
  supplierName: string;
  supplierInvoiceNo: string | null;
  notes: string | null;
  receivedBy: string;
  receivedAt: string;
  lines: ReceiptLineView[];
  movements: Array<{
    id: string;
    itemId: string;
    siteId: string;
    batchId: string;
    quantityDelta: number;
    movementType: StockMovementType;
    performedBy: string | null;
    occurredAt: string;
  }>;
}

export interface CreatePurchaseOrderInput {
  companyId: string;
  createdBy: string;
  poNumber?: string;
  supplierId: string;
  siteId: string;
  notes?: string | null;
  lines: Array<{
    itemId: string;
    variantId?: string | null;
    packLabel?: string | null;
    unitsPerPack?: number;
    orderedPacks?: number;
    orderedBaseUnits?: number;
    unitCostPerPack?: number | null;
  }>;
}

export interface CreateReceiptLineInput {
  purchaseOrderLineId: string;
  batchNumber: string;
  expiryDate: string;
  packLabel?: string | null;
  unitsPerPack?: number;
  receivedPacks?: number;
  quantityBaseUnits?: number;
  costPerPack?: number | null;
  costPerBaseUnit?: number | null;
}

export interface CreateReceiptInput {
  companyId: string;
  receivedBy: string;
  purchaseOrderId: string;
  receiptNumber?: string;
  supplierInvoiceNo?: string | null;
  notes?: string | null;
  idempotencyKey?: string | null;
  allowedSiteIds?: string[];
  lines: CreateReceiptLineInput[];
}

export interface CreateReceiptResult {
  receipt: ReceiptView;
  purchaseOrder: PurchaseOrderView;
  emittedEvents: StockUpdatedEvent[];
  idempotentReplay: boolean;
}

export interface SiteSummaryView {
  id: string;
  companyId: string;
  code: string;
  name: string;
  siteType: string;
}

export interface SupplierSummaryView {
  id: string;
  companyId: string;
  supplierCode: string;
  name: string;
}

export interface InventoryStorePort {
  findAuthAccountsByEmail(email: string): Promise<AuthUserCompanyRecord[]>;
  verifyMembership(
    userId: string,
    companyId: string,
  ): Promise<{ role: string; isActive: boolean; siteIds?: string[] } | null>;
  listSites(companyId: string): Promise<SiteSummaryView[]>;
  listSuppliers(companyId: string): Promise<SupplierSummaryView[]>;
  searchProducts(companyId: string, search: string): Promise<ProductSearchView[]>;
  getStockByCompany(
    companyId: string,
    filters?: { productId?: string; siteId?: string },
  ): Promise<StockPositionView[]>;
  createPurchaseOrder(input: CreatePurchaseOrderInput): Promise<PurchaseOrderView>;
  listPurchaseOrders(companyId: string): Promise<PurchaseOrderView[]>;
  getPurchaseOrder(companyId: string, poId: string): Promise<PurchaseOrderView | null>;
  createReceipt(input: CreateReceiptInput): Promise<CreateReceiptResult>;
  listReceipts(companyId: string): Promise<ReceiptView[]>;
  getReceipt(companyId: string, receiptId: string): Promise<ReceiptView | null>;
}
