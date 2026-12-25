import { Router } from "express";
import {
  createPurchaseOrderController,
  receivePurchaseOrderItemController,
} from "./receiving.controller";

const router = Router();

router.post("/purchase-orders", createPurchaseOrderController);

router.post(
  "/purchase-orders/:purchaseOrderId/receive",
  receivePurchaseOrderItemController
);

export default router;