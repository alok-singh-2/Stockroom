
import prisma from "../../config/prisma";

// Create a Purchase Order
export const createPurchaseOrder = async (data: {
  companyId: string;
  supplierId: string;
  poNumber: string;
  items: {
    itemId: string;
    orderedQuantity: number;
  }[];
}) => {
  return prisma.$transaction(async (tx) => {
    const supplier = await tx.supplier.findFirst({
      where: {
        id: data.supplierId,
        companyId: data.companyId,
        isActive: true,
      },
    });

    if (!supplier) {
      throw new Error("SUPPLIER_NOT_FOUND");
    }

    for (const item of data.items) {
      if (!Number.isInteger(item.orderedQuantity) || item.orderedQuantity <= 0) {
        throw new Error("INVALID_ORDER_QUANTITY");
      }

      const existingItem = await tx.item.findFirst({
        where: {
          id: item.itemId,
          companyId: data.companyId,
          isActive: true,
        },
      });

      if (!existingItem) {
        throw new Error("ITEM_NOT_FOUND");
      }
    }

    return tx.purchaseOrder.create({
      data: {
        companyId: data.companyId,
        supplierId: data.supplierId,
        poNumber: data.poNumber,
        items: {
          create: data.items,
        },
      },
      include: {
        items: true,
      },
    });
  });
};

// Receive stock against a Purchase Order
export const receivePurchaseOrderItem = async (data: {
  companyId: string;
  purchaseOrderId: string;
  purchaseOrderItemId: string;
  quantityReceived: number;
  receiptNumber: string;
}) => {
  if (!Number.isInteger(data.quantityReceived) || data.quantityReceived <= 0) {
    throw new Error("INVALID_RECEIPT_QUANTITY");
  }

  return prisma.$transaction(async (tx) => {
    const order = await tx.purchaseOrder.findFirst({
      where: {
        id: data.purchaseOrderId,
        companyId: data.companyId,
      },
      include: { items: true },
    });

    if (!order || order.status === "CANCELLED") {
      throw new Error("PURCHASE_ORDER_NOT_FOUND_OR_CANCELLED");
    }

    // Atomic database update prevents over-receiving,
    // including when two requests arrive simultaneously.
    const updatedRows = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "PurchaseOrderItem"
      SET "receivedQuantity" = "receivedQuantity" + ${data.quantityReceived}
      WHERE "id" = ${data.purchaseOrderItemId}
        AND "purchaseOrderId" = ${data.purchaseOrderId}
        AND "receivedQuantity" + ${data.quantityReceived} <= "orderedQuantity"
      RETURNING "id"
    `;

    if (updatedRows.length === 0) {
      throw new Error("OVER_RECEIPT_OR_ITEM_NOT_FOUND");
    }

    const receipt = await tx.receipt.create({
      data: {
        purchaseOrderId: data.purchaseOrderId,
        receiptNumber: data.receiptNumber,
        items: {
          create: {
            purchaseOrderItemId: data.purchaseOrderItemId,
            quantityReceived: data.quantityReceived,
          },
        },
      },
      include: { items: true },
    });

    const remainingItems = await tx.purchaseOrderItem.findMany({
      where: {
        purchaseOrderId: data.purchaseOrderId,
      },
    });

    const allReceived = remainingItems.every(
      (item) => item.receivedQuantity === item.orderedQuantity
    );

    const anyReceived = remainingItems.some(
      (item) => item.receivedQuantity > 0
    );

    await tx.purchaseOrder.update({
      where: { id: data.purchaseOrderId },
      data: {
        status: allReceived
          ? "RECEIVED"
          : anyReceived
            ? "PARTIALLY_RECEIVED"
            : "OPEN",
      },
    });

    return {
      receipt,
      items: remainingItems.map((item) => ({
        purchaseOrderItemId: item.id,
        orderedQuantity: item.orderedQuantity,
        receivedQuantity: item.receivedQuantity,
        remainingQuantity:
          item.orderedQuantity - item.receivedQuantity,
      })),
    };
  });
};
