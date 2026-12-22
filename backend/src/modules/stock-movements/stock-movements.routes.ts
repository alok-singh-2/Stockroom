import { Router } from "express";
import { authenticate } from "../auth/auth.controller";

import {
  createMovement,
  getMovements,
  getStockOnHand,
  movementNotAllowed,
} from "./stock-movements.controller";

const router = Router();

router.use(authenticate);

router.post("/", createMovement);
router.get("/", getMovements);
router.get("/stock-on-hand", getStockOnHand);

// Stock movements are append-only.
router.put("/:id", movementNotAllowed);
router.patch("/:id", movementNotAllowed);
router.delete("/:id", movementNotAllowed);

export default router;