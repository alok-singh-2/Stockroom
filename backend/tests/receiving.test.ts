import { describe, expect, it, vi } from 'vitest';
import { PrismaInventoryStore } from '../src/modules/inventory/prismaInventoryStore';
import { StockUpdatedEvent } from '../src/modules/inventory/types';
import { InMemoryInventoryStore } from '../src/modules/inventory/inMemoryInventoryStore';
import { parseReceiptExpiryDate } from '../src/modules/receiving/validation';
import { createApp } from '../src/server';

describe('Module 4 — Receiving & Client BRD Requirements (R1, R2, R9, R10, R13–R17, Acc #5)', () => {
  const authSecret = 'receiving-test-secret';

  async function setupContext() {
    const store = new InMemoryInventoryStore();
    const company = store.seedCompany({ id: 'greenkettle', name: 'Greenkettle Pharmacy Group' });
    const wh = store.seedSite({
      id: 'site-wh',
      companyId: company.id,
      code: 'WH',
      name: 'Satpur Central Warehouse',
      siteType: 'WAREHOUSE',
    });
    const s01 = store.seedSite({
      id: 'site-s01',
      companyId: company.id,
      code: 'S01',
      name: 'College Road Store',
      siteType: 'PHARMACY',
    });
    const supplier = store.seedSupplier({
      id: 'sup-cipla',
      companyId: company.id,
      supplierCode: 'CIPLA',
      name: 'Cipla Distributors Nashik',
    });
    const item = store.seedItem({
      id: 'item-para',
      companyId: company.id,
      itemCode: 'GK-0001',
      name: 'Paracetamol 500mg Tablet',
      genericName: 'Paracetamol',
      baseUnit: 'TABLET',
    });
    const stripVariant = store.seedVariant({
      id: 'var-strip-10',
      companyId: company.id,
      itemId: item.id,
      packLabel: 'Strip of 10',
      unitsPerPack: 10,
    });

    store.seedUserWithMembership({
      userId: 'usr-suresh',
      email: 'suresh@greenkettle.test',
      name: 'Suresh Patil',
      password: 'Password!123',
      companyId: company.id,
      role: 'WAREHOUSE_MANAGER',
    });
    store.seedUserWithMembership({
      userId: 'usr-counter',
      email: 'counter@greenkettle.test',
      name: 'Counter Staff',
      password: 'Password!123',
      companyId: company.id,
      role: 'STORE_STAFF',
    });
    store.seedUserWithMembership({
      userId: 'usr-s01-only',
      email: 's01mgr@greenkettle.test',
      name: 'S01 Restricted Manager',
      password: 'Password!123',
      companyId: company.id,
      role: 'WAREHOUSE_MANAGER',
      siteIds: [s01.id],
    });

    const emitted: StockUpdatedEvent[] = [];
    const app = await createApp({
      inventoryStore: store,
      authSecret,
      enableDevPreviewAuth: false,
      queue: null,
      onStockUpdated: (evt) => {
        emitted.push(evt);
      },
    });

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    async function login(email: string): Promise<string> {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'Password!123' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { token: string };
      return body.token;
    }

    return {
      store,
      company,
      wh,
      s01,
      supplier,
      item,
      stripVariant,
      emitted,
      baseUrl,
      login,
      cleanup: async () => {
        server.close();
        await (app.locals.close as (() => Promise<void>) | undefined)?.();
      },
    };
  }

  it('normalizes MM/YY and Mon-YYYY expiry dates to the last calendar day of the month (BRD Rule 2)', () => {
    expect(parseReceiptExpiryDate('03/27')).toBe('2027-03-31');
    expect(parseReceiptExpiryDate('02/28')).toBe('2028-02-29'); // leap year
    expect(parseReceiptExpiryDate('Apr-2027')).toBe('2027-04-30');
    expect(parseReceiptExpiryDate('2027-09-15')).toBe('2027-09-15');
    expect(() => parseReceiptExpiryDate('')).toThrowError(/compulsory/);
  });

  it('supports PO creation, partial deliveries, pack-to-base conversion, cost per base unit, and immutable StockMovement', async () => {
    const ctx = await setupContext();
    try {
      const token = await ctx.login('suresh@greenkettle.test');
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      };

      // R14: Create PO for 10 strips of 10 = 100 base tablets
      const createPoRes = await fetch(`${ctx.baseUrl}/api/v1/purchase-orders`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          poNumber: 'PO-2026-001',
          supplierId: ctx.supplier.id,
          siteId: ctx.wh.id,
          lines: [
            {
              itemId: ctx.item.id,
              variantId: ctx.stripVariant.id,
              orderedPacks: 10,
              unitCostPerPack: 92,
            },
          ],
        }),
      });
      expect(createPoRes.status).toBe(201);
      const poPayload = (await createPoRes.json()) as {
        purchaseOrder: {
          id: string;
          status: string;
          lines: Array<{ id: string; orderedBaseUnits: number; remainingBaseUnits: number }>;
        };
      };
      expect(poPayload.purchaseOrder.status).toBe('OPEN');
      expect(poPayload.purchaseOrder.lines[0].orderedBaseUnits).toBe(100);
      const poLineId = poPayload.purchaseOrder.lines[0].id;

      // R15 + R17 + Rule 1/2/4: Partial delivery #1 -> 4 strips (40 tablets), expiry 03/27 -> 2027-03-31
      const rcv1Res = await fetch(`${ctx.baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          purchaseOrderId: poPayload.purchaseOrder.id,
          supplierInvoiceNo: 'INV-101',
          idempotencyKey: 'grn-key-1',
          lines: [
            {
              purchaseOrderLineId: poLineId,
              batchNumber: 'B-PARA-01',
              expiryDate: '03/27',
              receivedPacks: 4,
              unitsPerPack: 10,
              costPerPack: 92,
            },
          ],
        }),
      });
      expect(rcv1Res.status).toBe(201);
      const rcv1Body = (await rcv1Res.json()) as {
        receipt: {
          lines: Array<{
            quantityBaseUnits: number;
            expiryDate: string;
            costPerBaseUnit: number;
          }>;
          movements: Array<{
            quantityDelta: number;
            movementType: string;
            performedBy: string;
          }>;
        };
        purchaseOrder: {
          status: string;
          lines: Array<{ receivedBaseUnits: number; remainingBaseUnits: number }>;
        };
      };

      expect(rcv1Body.receipt.lines[0].quantityBaseUnits).toBe(40);
      expect(rcv1Body.receipt.lines[0].expiryDate).toBe('2027-03-31');
      expect(rcv1Body.receipt.lines[0].costPerBaseUnit).toBe(9.2);
      expect(rcv1Body.receipt.movements[0]).toMatchObject({
        quantityDelta: 40,
        movementType: 'RECEIPT',
        performedBy: 'usr-suresh',
      });
      expect(rcv1Body.purchaseOrder.status).toBe('PARTIALLY_RECEIVED');
      expect(rcv1Body.purchaseOrder.lines[0]).toMatchObject({
        receivedBaseUnits: 40,
        remainingBaseUnits: 60,
      });

      // Live update hook emitted on commit
      expect(ctx.emitted).toHaveLength(1);
      expect(ctx.emitted[0]).toMatchObject({
        event: 'stock:updated',
        companyId: 'greenkettle',
        siteId: ctx.wh.id,
        itemId: ctx.item.id,
        quantityDelta: 40,
        movementType: 'RECEIPT',
      });

      // Idempotent replay with same idempotencyKey returns existing receipt without double-posting
      const replayRes = await fetch(`${ctx.baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          purchaseOrderId: poPayload.purchaseOrder.id,
          idempotencyKey: 'grn-key-1',
          lines: [
            {
              purchaseOrderLineId: poLineId,
              batchNumber: 'B-PARA-01',
              expiryDate: '03/27',
              receivedPacks: 4,
              unitsPerPack: 10,
            },
          ],
        }),
      });
      expect(replayRes.status).toBe(200);
      expect(ctx.emitted).toHaveLength(1);

      // Partial delivery #2 -> remaining 6 strips split across 2 batches in a single receipt (20 + 40 = 60 tablets)
      const rcv2Res = await fetch(`${ctx.baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          purchaseOrderId: poPayload.purchaseOrder.id,
          lines: [
            {
              purchaseOrderLineId: poLineId,
              batchNumber: 'B-PARA-02',
              expiryDate: 'Feb-2028',
              receivedPacks: 2,
              unitsPerPack: 10,
              costPerPack: 95,
            },
            {
              purchaseOrderLineId: poLineId,
              batchNumber: 'B-PARA-03',
              expiryDate: '04/28',
              receivedPacks: 4,
              unitsPerPack: 10,
              costPerPack: 96,
            },
          ],
        }),
      });
      expect(rcv2Res.status).toBe(201);
      const rcv2Body = (await rcv2Res.json()) as {
        purchaseOrder: { status: string; lines: Array<{ remainingBaseUnits: number }> };
      };
      expect(rcv2Body.purchaseOrder.status).toBe('RECEIVED');
      expect(rcv2Body.purchaseOrder.lines[0].remainingBaseUnits).toBe(0);

      // Verify GET /api/v1/stock shows all three batches totaling 100 base tablets
      const stockRes = await fetch(`${ctx.baseUrl}/api/v1/stock?productId=${ctx.item.id}`, {
        headers,
      });
      expect(stockRes.status).toBe(200);
      const stockBody = (await stockRes.json()) as {
        stock: Array<{ batchNumber: string; stockOnHand: number; expiryDate: string }>;
      };
      expect(stockBody.stock).toHaveLength(3);
      const total = stockBody.stock.reduce((sum, row) => sum + row.stockOnHand, 0);
      expect(total).toBe(100);
    } finally {
      await ctx.cleanup();
    }
  });

  it('rejects missing batch/expiry, over-receipts (including concurrent requests), disallowed roles/sites, and recalled batches', async () => {
    const ctx = await setupContext();
    try {
      const sureshToken = await ctx.login('suresh@greenkettle.test');
      const counterToken = await ctx.login('counter@greenkettle.test');
      const s01OnlyToken = await ctx.login('s01mgr@greenkettle.test');

      const sureshHeaders = {
        Authorization: `Bearer ${sureshToken}`,
        'Content-Type': 'application/json',
      };

      // R1: Counter staff (STORE_STAFF) cannot create PO or receive
      const rolePoRes = await fetch(`${ctx.baseUrl}/api/v1/purchase-orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${counterToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          supplierId: ctx.supplier.id,
          siteId: ctx.wh.id,
          lines: [{ itemId: ctx.item.id, orderedBaseUnits: 50 }],
        }),
      });
      expect(rolePoRes.status).toBe(403);

      // Create PO for 50 tablets at WH
      const poRes = await fetch(`${ctx.baseUrl}/api/v1/purchase-orders`, {
        method: 'POST',
        headers: sureshHeaders,
        body: JSON.stringify({
          supplierId: ctx.supplier.id,
          siteId: ctx.wh.id,
          lines: [{ itemId: ctx.item.id, orderedBaseUnits: 50 }],
        }),
      });
      const { purchaseOrder } = (await poRes.json()) as {
        purchaseOrder: { id: string; lines: Array<{ id: string }> };
      };
      const poLineId = purchaseOrder.lines[0].id;

      // R2: Manager restricted to S01 cannot receive against WH PO
      const wrongSiteRes = await fetch(`${ctx.baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${s01OnlyToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          purchaseOrderId: purchaseOrder.id,
          lines: [
            {
              purchaseOrderLineId: poLineId,
              batchNumber: 'B-SITE-FAIL',
              expiryDate: '06/27',
              quantityBaseUnits: 10,
            },
          ],
        }),
      });
      expect(wrongSiteRes.status).toBe(403);

      // R17: Missing batchNumber or expiryDate returns 400
      const noBatchRes = await fetch(`${ctx.baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers: sureshHeaders,
        body: JSON.stringify({
          purchaseOrderId: purchaseOrder.id,
          lines: [{ purchaseOrderLineId: poLineId, batchNumber: '', expiryDate: '06/27', quantityBaseUnits: 10 }],
        }),
      });
      expect(noBatchRes.status).toBe(400);

      const noExpiryRes = await fetch(`${ctx.baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers: sureshHeaders,
        body: JSON.stringify({
          purchaseOrderId: purchaseOrder.id,
          lines: [{ purchaseOrderLineId: poLineId, batchNumber: 'B-OK', expiryDate: '', quantityBaseUnits: 10 }],
        }),
      });
      expect(noExpiryRes.status).toBe(400);

      // Recalled batch cannot be received
      ctx.store.seedOpeningStock({
        companyId: ctx.company.id,
        itemId: ctx.item.id,
        siteId: ctx.wh.id,
        batchNumber: 'B-RECALLED-99',
        expiryDate: '2027-05-31',
        quantityBaseUnits: 5,
        isRecalled: true,
      });
      const recalledRes = await fetch(`${ctx.baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers: sureshHeaders,
        body: JSON.stringify({
          purchaseOrderId: purchaseOrder.id,
          lines: [
            {
              purchaseOrderLineId: poLineId,
              batchNumber: 'B-RECALLED-99',
              expiryDate: '05/27',
              quantityBaseUnits: 10,
            },
          ],
        }),
      });
      expect(recalledRes.status).toBe(409);

      // R16 + Acceptance #5: Single over-receipt (> 50) rejected
      const overRes = await fetch(`${ctx.baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers: sureshHeaders,
        body: JSON.stringify({
          purchaseOrderId: purchaseOrder.id,
          lines: [
            {
              purchaseOrderLineId: poLineId,
              batchNumber: 'B-OVER',
              expiryDate: '06/27',
              quantityBaseUnits: 51,
            },
          ],
        }),
      });
      expect(overRes.status).toBe(400);

      // R13 + R16: Concurrent receipts racing for 30 + 30 against ordered 50 -> only ONE succeeds, one fails
      const [concA, concB] = await Promise.all([
        fetch(`${ctx.baseUrl}/api/v1/receipts`, {
          method: 'POST',
          headers: sureshHeaders,
          body: JSON.stringify({
            purchaseOrderId: purchaseOrder.id,
            lines: [
              {
                purchaseOrderLineId: poLineId,
                batchNumber: 'B-CONC-1',
                expiryDate: '07/27',
                quantityBaseUnits: 30,
              },
            ],
          }),
        }),
        fetch(`${ctx.baseUrl}/api/v1/receipts`, {
          method: 'POST',
          headers: sureshHeaders,
          body: JSON.stringify({
            purchaseOrderId: purchaseOrder.id,
            lines: [
              {
                purchaseOrderLineId: poLineId,
                batchNumber: 'B-CONC-2',
                expiryDate: '07/27',
                quantityBaseUnits: 30,
              },
            ],
          }),
        }),
      ]);

      const statuses = [concA.status, concB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 400]);

      const poAfter = (await (
        await fetch(`${ctx.baseUrl}/api/v1/purchase-orders/${purchaseOrder.id}`, {
          headers: sureshHeaders,
        })
      ).json()) as { purchaseOrder: { lines: Array<{ receivedBaseUnits: number }> } };
      expect(poAfter.purchaseOrder.lines[0].receivedBaseUnits).toBe(30);
    } finally {
      await ctx.cleanup();
    }
  });

  it('executes PrismaInventoryStore receipt inside $transaction with FOR UPDATE row locks and rejects cross-company products with 404', async () => {
    const queryRawCalls: string[] = [];
    const tx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        queryRawCalls.push(strings.join('?'));
        return [{ id: 'po-1' }];
      }),
      receipt: {
        findUnique: vi.fn(),
        create: vi.fn(async () => ({ id: 'rcp-1' })),
        findUniqueOrThrow: vi.fn(async () => ({
          id: 'rcp-1',
          companyId: 'greenkettle',
          receiptNumber: 'GRN-0001',
          purchaseOrderId: 'po-1',
          purchaseOrder: { poNumber: 'PO-0001' },
          siteId: 'site-wh',
          site: { code: 'WH', name: 'Satpur WH' },
          supplierId: 'sup-1',
          supplier: { supplierCode: 'CIPLA', name: 'Cipla' },
          supplierInvoiceNo: 'INV-1',
          notes: null,
          receivedBy: 'usr-1',
          receivedAt: new Date('2026-12-23T10:00:00.000Z'),
          lines: [
            {
              id: 'rcpl-1',
              receiptId: 'rcp-1',
              purchaseOrderLineId: 'pol-1',
              itemId: 'item-1',
              item: { itemCode: 'GK-1', name: 'Paracetamol', baseUnit: 'TABLET' },
              batchId: 'bat-1',
              batchNumber: 'B-TX-1',
              expiryDate: new Date('2027-03-31T00:00:00.000Z'),
              packLabel: 'Strip of 10',
              unitsPerPack: 10,
              receivedPacks: 2,
              quantityBaseUnits: 20,
              costPerPack: 92,
              costPerBaseUnit: 9.2,
            },
          ],
        })),
      },
      purchaseOrder: {
        findUniqueOrThrow: vi.fn(async () => ({
          id: 'po-1',
          companyId: 'greenkettle',
          status: 'OPEN',
          siteId: 'site-wh',
          supplierId: 'sup-1',
          lines: [
            {
              id: 'pol-1',
              itemId: 'item-1',
              packLabel: 'Strip of 10',
              unitsPerPack: 10,
              orderedBaseUnits: 50,
              receivedBaseUnits: 0,
              unitCostPerPack: 92,
            },
          ],
        })),
        update: vi.fn(),
        findUniqueOrThrow2: vi.fn(),
      },
      batch: {
        findUnique: vi.fn(async () => null),
        upsert: vi.fn(async () => ({ id: 'bat-1' })),
      },
      receiptLine: {
        create: vi.fn(async () => ({ id: 'rcpl-1' })),
      },
      purchaseOrderLine: {
        update: vi.fn(),
        findMany: vi.fn(async () => [{ orderedBaseUnits: 50, receivedBaseUnits: 20 }]),
      },
      stockMovement: {
        create: vi.fn(async () => ({
          id: 'mov-1',
          itemId: 'item-1',
          siteId: 'site-wh',
          batchId: 'bat-1',
          quantityDelta: 20,
          movementType: 'RECEIPT',
          performedBy: 'usr-1',
          occurredAt: new Date('2026-12-23T10:00:00.000Z'),
        })),
      },
    };

    // Second findUniqueOrThrow returns full PO with supplier/site/lines
    tx.purchaseOrder.findUniqueOrThrow = vi
      .fn()
      .mockResolvedValueOnce({
        id: 'po-1',
        companyId: 'greenkettle',
        status: 'OPEN',
        siteId: 'site-wh',
        supplierId: 'sup-1',
        lines: [
          {
            id: 'pol-1',
            itemId: 'item-1',
            packLabel: 'Strip of 10',
            unitsPerPack: 10,
            orderedBaseUnits: 50,
            receivedBaseUnits: 0,
            unitCostPerPack: 92,
          },
        ],
      })
      .mockResolvedValueOnce({
        id: 'po-1',
        companyId: 'greenkettle',
        poNumber: 'PO-0001',
        supplierId: 'sup-1',
        supplier: { supplierCode: 'CIPLA', name: 'Cipla' },
        siteId: 'site-wh',
        site: { code: 'WH', name: 'Satpur WH' },
        status: 'PARTIALLY_RECEIVED',
        notes: null,
        createdBy: 'usr-1',
        createdAt: new Date('2026-12-23T09:00:00.000Z'),
        lines: [
          {
            id: 'pol-1',
            purchaseOrderId: 'po-1',
            itemId: 'item-1',
            item: { itemCode: 'GK-1', name: 'Paracetamol', baseUnit: 'TABLET' },
            variantId: null,
            packLabel: 'Strip of 10',
            unitsPerPack: 10,
            orderedPacks: 5,
            orderedBaseUnits: 50,
            receivedBaseUnits: 20,
            unitCostPerPack: 92,
          },
        ],
      });

    const prismaMock = {
      $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx)),
      item: {
        findFirst: vi.fn(async () => null),
      },
    };

    const store = new PrismaInventoryStore(prismaMock as never);

    // Cross-company stock lookup fails with 404 PRODUCT_NOT_FOUND
    await expect(
      store.getStockByCompany('company-a', { productId: 'company-b-item' }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'PRODUCT_NOT_FOUND' });

    const result = await store.createReceipt({
      companyId: 'greenkettle',
      receivedBy: 'usr-1',
      purchaseOrderId: 'po-1',
      lines: [
        {
          purchaseOrderLineId: 'pol-1',
          batchNumber: 'B-TX-1',
          expiryDate: '2027-03-31',
          receivedPacks: 2,
          unitsPerPack: 10,
          costPerPack: 92,
        },
      ],
    });

    expect(queryRawCalls.some((q) => q.includes('FOR UPDATE'))).toBe(true);
    expect(tx.stockMovement.create).toHaveBeenCalledTimes(1);
    expect(result.purchaseOrder.status).toBe('PARTIALLY_RECEIVED');
    expect(result.receipt.lines[0].quantityBaseUnits).toBe(20);
  });
});
