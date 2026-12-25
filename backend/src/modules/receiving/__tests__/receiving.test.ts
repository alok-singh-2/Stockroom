import { afterAll, describe, expect, it } from "vitest";
import prisma from "../../../config/prisma";
import {
  createPurchaseOrder,
  receivePurchaseOrderItem,
} from "../receiving.service";

const companyId = process.env.TEST_COMPANY_ID!;
const supplierId = process.env.TEST_SUPPLIER_ID!;
const itemId = process.env.TEST_ITEM_ID!;

const createTestOrder = async () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const order = await createPurchaseOrder({
    companyId,
    supplierId,
    poNumber: `TEST-PO-${suffix}`,
    items: [{ itemId, orderedQuantity: 5 }],
  });

  return {
    orderId: order.id,
    orderItemId: order.items[0].id,
    suffix,
  };
};

describe("Purchase Order Receiving", () => {
  it("should accept a partial receipt and show remaining quantity", async () => {
    const testOrder = await createTestOrder();

    const result = await receivePurchaseOrderItem({
      companyId,
      purchaseOrderId: testOrder.orderId,
      purchaseOrderItemId: testOrder.orderItemId,
      quantityReceived: 3,
      receiptNumber: `TEST-RCP-${testOrder.suffix}`,
    });

    expect(result.items[0].orderedQuantity).toBe(5);
    expect(result.items[0].receivedQuantity).toBe(3);
    expect(result.items[0].remainingQuantity).toBe(2);
  });

  it("should reject a receipt that exceeds the ordered quantity", async () => {
    const testOrder = await createTestOrder();

    await receivePurchaseOrderItem({
      companyId,
      purchaseOrderId: testOrder.orderId,
      purchaseOrderItemId: testOrder.orderItemId,
      quantityReceived: 3,
      receiptNumber: `TEST-RCP-A-${testOrder.suffix}`,
    });

    await expect(
      receivePurchaseOrderItem({
        companyId,
        purchaseOrderId: testOrder.orderId,
        purchaseOrderItemId: testOrder.orderItemId,
        quantityReceived: 3,
        receiptNumber: `TEST-RCP-B-${testOrder.suffix}`,
      })
    ).rejects.toThrow("OVER_RECEIPT_OR_ITEM_NOT_FOUND");
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});