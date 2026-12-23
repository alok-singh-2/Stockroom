import { Router, Response } from 'express';
import { AuthenticatedRequest } from '../../lib/auth';
import {
  DomainError,
  InventoryStorePort,
  StockUpdateListener,
} from '../inventory/types';
import { parseReceiptExpiryDate } from './validation';

const ALLOWED_RECEIVING_ROLES = new Set([
  'ADMIN',
  'ADMINISTRATOR',
  'WAREHOUSE_MANAGER',
]);

function requireReceivingRole(
  req: AuthenticatedRequest,
  res: Response,
): { userId: string; companyId: string; role: string; siteIds?: string[] } | null {
  if (!req.auth?.companyId || !req.auth.userId) {
    res.status(401).json({ error: 'Authentication required' });
    return null;
  }
  if (!ALLOWED_RECEIVING_ROLES.has(req.auth.role.toUpperCase())) {
    res.status(403).json({ error: 'Insufficient permissions for receiving workflow' });
    return null;
  }
  return req.auth;
}

function handleDomainError(res: Response, err: unknown): void {
  if (err instanceof DomainError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  throw err;
}

export function createPurchaseOrdersRouter(options: {
  store: InventoryStorePort;
}): Router {
  const router = Router();
  const { store } = options;

  router.get('/', async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const purchaseOrders = await store.listPurchaseOrders(req.auth.companyId);
    res.json({ purchaseOrders });
  });

  router.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const po = await store.getPurchaseOrder(req.auth.companyId, String(req.params.id));
    if (!po) {
      res.status(404).json({ error: 'Purchase order not found' });
      return;
    }
    res.json({ purchaseOrder: po });
  });

  router.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const auth = requireReceivingRole(req, res);
    if (!auth) return;

    const { poNumber, supplierId, siteId, notes, lines } = req.body ?? {};
    if (typeof supplierId !== 'string' || !supplierId.trim()) {
      res.status(400).json({ error: 'supplierId is required' });
      return;
    }
    if (typeof siteId !== 'string' || !siteId.trim()) {
      res.status(400).json({ error: 'siteId is required' });
      return;
    }
    if (auth.siteIds && !auth.siteIds.includes(siteId.trim())) {
      res.status(403).json({ error: 'User is not authorized for the target site' });
      return;
    }
    if (!Array.isArray(lines) || lines.length === 0) {
      res.status(400).json({ error: 'At least one purchase order line is required' });
      return;
    }

    try {
      const purchaseOrder = await store.createPurchaseOrder({
        companyId: auth.companyId,
        createdBy: auth.userId,
        poNumber: typeof poNumber === 'string' && poNumber.trim() ? poNumber.trim() : undefined,
        supplierId: supplierId.trim(),
        siteId: siteId.trim(),
        notes: typeof notes === 'string' ? notes.trim() || null : null,
        lines,
      });
      res.status(201).json({ purchaseOrder });
    } catch (err) {
      handleDomainError(res, err);
    }
  });

  return router;
}

export function createReceiptsRouter(options: {
  store: InventoryStorePort;
  onStockUpdated?: StockUpdateListener;
}): Router {
  const router = Router();
  const { store, onStockUpdated } = options;

  router.get('/', async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const receipts = await store.listReceipts(req.auth.companyId);
    res.json({ receipts });
  });

  router.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
    if (!req.auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const receipt = await store.getReceipt(req.auth.companyId, String(req.params.id));
    if (!receipt) {
      res.status(404).json({ error: 'Receipt not found' });
      return;
    }
    res.json({ receipt });
  });

  router.post('/', async (req: AuthenticatedRequest, res: Response) => {
    const auth = requireReceivingRole(req, res);
    if (!auth) return;

    const {
      purchaseOrderId,
      receiptNumber,
      supplierInvoiceNo,
      notes,
      idempotencyKey,
      lines,
    } = req.body ?? {};

    if (typeof purchaseOrderId !== 'string' || !purchaseOrderId.trim()) {
      res.status(400).json({ error: 'purchaseOrderId is required' });
      return;
    }
    if (!Array.isArray(lines) || lines.length === 0) {
      res.status(400).json({ error: 'At least one receipt line is required' });
      return;
    }

    try {
      const normalizedLines = lines.map((line: Record<string, unknown>, index: number) => {
        if (typeof line?.purchaseOrderLineId !== 'string' || !line.purchaseOrderLineId.trim()) {
          throw new DomainError(
            400,
            `lines[${index}].purchaseOrderLineId is required`,
            'MISSING_PO_LINE',
          );
        }
        if (typeof line.batchNumber !== 'string' || !line.batchNumber.trim()) {
          throw new DomainError(
            400,
            `lines[${index}].batchNumber is compulsory for every received line`,
            'MISSING_BATCH_NUMBER',
          );
        }
        const normalizedExpiry = parseReceiptExpiryDate(line.expiryDate);
        return {
          purchaseOrderLineId: line.purchaseOrderLineId.trim(),
          batchNumber: line.batchNumber.trim(),
          expiryDate: normalizedExpiry,
          packLabel: typeof line.packLabel === 'string' ? line.packLabel.trim() || null : null,
          unitsPerPack: line.unitsPerPack as number | undefined,
          receivedPacks: line.receivedPacks as number | undefined,
          quantityBaseUnits: line.quantityBaseUnits as number | undefined,
          costPerPack: line.costPerPack as number | null | undefined,
          costPerBaseUnit: line.costPerBaseUnit as number | null | undefined,
        };
      });

      const result = await store.createReceipt({
        companyId: auth.companyId,
        receivedBy: auth.userId,
        purchaseOrderId: purchaseOrderId.trim(),
        receiptNumber:
          typeof receiptNumber === 'string' && receiptNumber.trim()
            ? receiptNumber.trim()
            : undefined,
        supplierInvoiceNo:
          typeof supplierInvoiceNo === 'string' ? supplierInvoiceNo.trim() || null : null,
        notes: typeof notes === 'string' ? notes.trim() || null : null,
        idempotencyKey:
          typeof idempotencyKey === 'string' && idempotencyKey.trim()
            ? idempotencyKey.trim()
            : null,
        allowedSiteIds: auth.siteIds,
        lines: normalizedLines,
      });

      if (!result.idempotentReplay && onStockUpdated) {
        for (const evt of result.emittedEvents) {
          await onStockUpdated(evt);
        }
      }

      res.status(result.idempotentReplay ? 200 : 201).json({
        receipt: result.receipt,
        purchaseOrder: result.purchaseOrder,
        emittedEvents: result.emittedEvents,
        idempotentReplay: result.idempotentReplay,
      });
    } catch (err) {
      handleDomainError(res, err);
    }
  });

  return router;
}
