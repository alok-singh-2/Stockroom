
import { Request, Response } from "express";
import {
  createPurchaseOrder,
  receivePurchaseOrderItem,
} from "./receiving.service";

export const createPurchaseOrderController = async (
  req: Request,
  res: Response
) => {
  try {
    const { companyId, supplierId, poNumber, items } = req.body ?? {};

    if (
      !companyId ||
      !supplierId ||
      !poNumber?.trim?.() ||
      !Array.isArray(items) ||
      items.length === 0
    ) {
      return res.status(400).json({
        message: "companyId, supplierId, poNumber and items are required",
      });
    }

    const purchaseOrder = await createPurchaseOrder({
      companyId,
      supplierId,
      poNumber,
      items,
    });

    return res.status(201).json({
      message: "Purchase order created successfully",
      data: purchaseOrder,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";

    if (
      [
        "SUPPLIER_NOT_FOUND",
        "ITEM_NOT_FOUND",
        "INVALID_ORDER_QUANTITY",
      ].includes(message)
    ) {
      return res.status(400).json({ message });
    }

    return res.status(500).json({
      message: "Failed to create purchase order",
    });
  }
};

export const receivePurchaseOrderItemController = async (
  req: Request,
  res: Response
) => {
  try {
    const { companyId, purchaseOrderItemId, quantityReceived, receiptNumber } =
      req.body ?? {};

    const purchaseOrderId = req.params.purchaseOrderId;

if (typeof purchaseOrderId !== "string") {
  return res.status(400).json({
    message: "Invalid purchase order ID",
  });
}

    if (
      !companyId ||
      !purchaseOrderItemId ||
      !receiptNumber?.trim?.() ||
      !Number.isInteger(quantityReceived) ||
      quantityReceived <= 0
    ) {
      return res.status(400).json({
        message:
          "companyId, purchaseOrderItemId, positive integer quantityReceived and receiptNumber are required",
      });
    }

    const result = await receivePurchaseOrderItem({
      companyId,
      purchaseOrderId,
      purchaseOrderItemId,
      quantityReceived,
      receiptNumber,
    });

    return res.status(201).json({
      message: "Stock receipt recorded successfully",
      data: result,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";

    if (
      message === "OVER_RECEIPT_OR_ITEM_NOT_FOUND" ||
      message === "INVALID_RECEIPT_QUANTITY" ||
      message === "PURCHASE_ORDER_NOT_FOUND_OR_CANCELLED"
    ) {
      return res.status(400).json({ message });
    }

    return res.status(500).json({
      message: "Failed to record stock receipt",
    });
  }
};
