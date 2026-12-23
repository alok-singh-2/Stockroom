import { describe, expect, it } from 'vitest';
import { InMemoryInventoryStore } from '../src/modules/inventory/inMemoryInventoryStore';
import { createApp } from '../src/server';

describe('Company Isolation (BRD R3, Annexure A.2, Acceptance #1)', () => {
  const authSecret = 'company-isolation-test-secret';

  it('logs in as a user of Company A and proves Company B stock, products, POs, and receipts are completely isolated', async () => {
    const store = new InMemoryInventoryStore();

    // Create two separate companies (Company A & Company B)
    const companyA = store.seedCompany({ id: 'comp-a', name: 'Greenkettle Pharmacy Group' });
    const companyB = store.seedCompany({ id: 'comp-b', name: 'MedPlus Rival Pharmacy' });

    // Create one warehouse site per company
    const siteA = store.seedSite({
      id: 'site-a-wh',
      companyId: companyA.id,
      code: 'WH',
      name: 'Satpur Central Warehouse',
    });
    const siteB = store.seedSite({
      id: 'site-b-wh',
      companyId: companyB.id,
      code: 'WH',
      name: 'Pune Central Warehouse',
    });

    // Create one supplier per company
    const supplierA = store.seedSupplier({
      id: 'sup-a-1',
      companyId: companyA.id,
      supplierCode: 'SUP-A',
      name: 'Cipla Distributors Nashik',
    });
    const supplierB = store.seedSupplier({
      id: 'sup-b-1',
      companyId: companyB.id,
      supplierCode: 'SUP-B',
      name: 'Sun Pharma Pune',
    });

    // Create one item with opening stock for EACH company
    const itemA = store.seedItem({
      id: 'item-a-1',
      companyId: companyA.id,
      itemCode: 'GK-PARA-500',
      name: 'Paracetamol 500mg Tablet',
      genericName: 'Paracetamol',
      baseUnit: 'TABLET',
    });
    store.seedOpeningStock({
      companyId: companyA.id,
      itemId: itemA.id,
      siteId: siteA.id,
      batchNumber: 'BATCH-A-01',
      expiryDate: '2027-03-31',
      quantityBaseUnits: 120,
      costPerBaseUnit: 0.92,
    });

    const itemB = store.seedItem({
      id: 'item-b-1',
      companyId: companyB.id,
      itemCode: 'MP-PANTO-40',
      name: 'Pantoprazole 40mg Secret Stock',
      genericName: 'Pantoprazole',
      baseUnit: 'TABLET',
    });
    store.seedOpeningStock({
      companyId: companyB.id,
      itemId: itemB.id,
      siteId: siteB.id,
      batchNumber: 'BATCH-B-99',
      expiryDate: '2027-06-30',
      quantityBaseUnits: 500,
      costPerBaseUnit: 4.5,
    });

    // Seed users in Company A and Company B
    store.seedUserWithMembership({
      userId: 'user-a',
      email: 'suresh@greenkettle.test',
      name: 'Suresh Patil',
      password: 'PasswordA#2026',
      companyId: companyA.id,
      role: 'WAREHOUSE_MANAGER',
    });
    const userB = store.seedUserWithMembership({
      userId: 'user-b',
      email: 'manager@medplus.test',
      name: 'Rival Manager',
      password: 'PasswordB#2026',
      companyId: companyB.id,
      role: 'WAREHOUSE_MANAGER',
    });

    // Also create a PO and Receipt in Company B to test cross-company Receiving isolation
    const poB = await store.createPurchaseOrder({
      companyId: companyB.id,
      createdBy: userB.userId,
      supplierId: supplierB.id,
      siteId: siteB.id,
      lines: [{ itemId: itemB.id, orderedBaseUnits: 100 }],
    });
    const receiptB = await store.createReceipt({
      companyId: companyB.id,
      receivedBy: userB.userId,
      purchaseOrderId: poB.id,
      lines: [
        {
          purchaseOrderLineId: poB.lines[0].id,
          batchNumber: 'BATCH-B-RCV',
          expiryDate: '2027-08-31',
          quantityBaseUnits: 40,
        },
      ],
    });

    const app = await createApp({
      inventoryStore: store,
      authSecret,
      enableDevPreviewAuth: false,
      queue: null,
    });

    const server = app.listen(0);
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Log in as Company A user via POST /api/v1/auth/login
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'suresh@greenkettle.test',
          password: 'PasswordA#2026',
        }),
      });
      expect(loginRes.status).toBe(200);
      const loginBody = (await loginRes.json()) as {
        token: string;
        user: { companyId: string; role: string };
      };
      expect(loginBody.user.companyId).toBe(companyA.id);
      const headersA = {
        Authorization: `Bearer ${loginBody.token}`,
        'Content-Type': 'application/json',
      };

      // 2. Company A calls GET /api/v1/stock -> only Company A item present; Company B item missing
      const stockRes = await fetch(`${baseUrl}/api/v1/stock`, { headers: headersA });
      expect(stockRes.status).toBe(200);
      const stockBody = (await stockRes.json()) as {
        stock: Array<{ companyId: string; itemId: string; itemName: string; stockOnHand: number }>;
      };
      expect(stockBody.stock).toHaveLength(1);
      expect(stockBody.stock[0].companyId).toBe(companyA.id);
      expect(stockBody.stock[0].itemId).toBe(itemA.id);
      expect(stockBody.stock[0].stockOnHand).toBe(120);
      expect(stockBody.stock.some((row) => row.itemId === itemB.id)).toBe(false);

      // 3. Company A explicitly requests Company B's productId -> 404 "not found" (BRD A.2)
      const crossStockRes = await fetch(`${baseUrl}/api/v1/stock?productId=${itemB.id}`, {
        headers: headersA,
      });
      expect(crossStockRes.status).toBe(404);

      // 4. Company A searches products for Company B's item name -> empty list
      const searchRes = await fetch(
        `${baseUrl}/api/v1/products?search=${encodeURIComponent('Pantoprazole')}`,
        { headers: headersA },
      );
      expect(searchRes.status).toBe(200);
      const searchBody = (await searchRes.json()) as { products: unknown[] };
      expect(searchBody.products).toEqual([]);

      // 5. Company A tries to read/use Company B's PO or Receipt -> 404 "not found"
      expect(
        (await fetch(`${baseUrl}/api/v1/purchase-orders/${poB.id}`, { headers: headersA })).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${baseUrl}/api/v1/receipts/${receiptB.receipt.id}`, {
            headers: headersA,
          })
        ).status,
      ).toBe(404);

      const crossReceiveRes = await fetch(`${baseUrl}/api/v1/receipts`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          purchaseOrderId: poB.id,
          lines: [
            {
              purchaseOrderLineId: poB.lines[0].id,
              batchNumber: 'HIJACK-01',
              expiryDate: '12/27',
              quantityBaseUnits: 10,
            },
          ],
        }),
      });
      expect(crossReceiveRes.status).toBe(404);

      const crossPoRes = await fetch(`${baseUrl}/api/v1/purchase-orders`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          supplierId: supplierB.id,
          siteId: siteA.id,
          lines: [{ itemId: itemA.id, orderedBaseUnits: 10 }],
        }),
      });
      expect(crossPoRes.status).toBe(404);

      // Sanity: Company A CAN still create a PO and view supplierA / siteA within Company A
      const ownPoRes = await fetch(`${baseUrl}/api/v1/purchase-orders`, {
        method: 'POST',
        headers: headersA,
        body: JSON.stringify({
          supplierId: supplierA.id,
          siteId: siteA.id,
          lines: [{ itemId: itemA.id, orderedBaseUnits: 20 }],
        }),
      });
      expect(ownPoRes.status).toBe(201);
    } finally {
      server.close();
      await (app.locals.close as (() => Promise<void>) | undefined)?.();
    }
  });
});
