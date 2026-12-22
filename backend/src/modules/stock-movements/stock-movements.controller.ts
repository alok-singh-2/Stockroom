import { Request, Response } from "express";
import { StockMovementType } from "../../../generated/prisma/client";
import prisma from "../../config/prisma";

const getUserId = (req: Request): string | undefined => {
  return (req as any).userId;
};

// Verify that the logged-in user belongs to this company.
const hasCompanyAccess = async (userId: string, companyId: string) => {
  const membership = await prisma.companyMembership.findFirst({
    where: {
      userId,
      companyId,
      isActive: true,
    },
  });

  return !!membership;
};

// POST /api/movements
export const createMovement = async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }

    const {
      companyId,
      itemId,
      siteId,
      batchId,
      quantityDelta,
      movementType,
      referenceType,
      referenceId,
      reasonCode,
      reasonNote,
      idempotencyKey,
    } = req.body ?? {};

    if (
      !companyId ||
      !itemId ||
      !siteId ||
      !batchId ||
      quantityDelta === undefined ||
      !movementType
    ) {
      return res.status(400).json({
        message:
          "companyId, itemId, siteId, batchId, quantityDelta and movementType are required",
      });
    }

    if (
      !Number.isInteger(quantityDelta) ||
      quantityDelta === 0
    ) {
      return res.status(400).json({
        message: "quantityDelta must be a non-zero integer",
      });
    }

    if (
      !Object.values(StockMovementType).includes(
        movementType as StockMovementType
      )
    ) {
      return res.status(400).json({
        message: "Invalid movementType",
      });
    }

    const hasAccess = await hasCompanyAccess(userId, companyId);

    if (!hasAccess) {
      return res.status(403).json({
        message: "You do not have access to this company",
      });
    }

    const [item, site, batch] = await Promise.all([
      prisma.item.findFirst({
        where: { id: itemId, companyId },
      }),
      prisma.site.findFirst({
        where: { id: siteId, companyId },
      }),
      prisma.batch.findFirst({
        where: { id: batchId, companyId, itemId },
      }),
    ]);

    if (!item) {
      return res.status(404).json({ message: "Item not found" });
    }

    if (!site) {
      return res.status(404).json({ message: "Site not found" });
    }

    if (!batch) {
      return res.status(404).json({
        message: "Batch not found for this item and company",
      });
    }

    const movement = await prisma.stockMovement.create({
      data: {
        companyId,
        itemId,
        siteId,
        batchId,
        quantityDelta,
        movementType: movementType as StockMovementType,
        referenceType: referenceType || null,
        referenceId: referenceId || null,
        reasonCode: reasonCode || null,
        reasonNote: reasonNote || null,
        idempotencyKey: idempotencyKey || null,
        performedBy: userId,
      },
      include: {
        performer: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return res.status(201).json({
      message: "Stock movement created successfully",
      movement,
    });
  } catch (error: any) {
    console.error("Create movement error:", error);

    if (error.code === "P2002") {
      return res.status(409).json({
        message: "Duplicate idempotency key",
      });
    }

    return res.status(500).json({
      message: "Could not create stock movement",
    });
  }
};

// GET /api/movements
export const getMovements = async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const companyId = req.query.companyId;

    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }

    if (typeof companyId !== "string" || !companyId) {
      return res.status(400).json({ message: "companyId is required" });
    }

    const hasAccess = await hasCompanyAccess(userId, companyId);

    if (!hasAccess) {
      return res.status(403).json({
        message: "You do not have access to this company",
      });
    }

    const { itemId, siteId, batchId } = req.query;

    const movements = await prisma.stockMovement.findMany({
      where: {
        companyId,
        ...(typeof itemId === "string" ? { itemId } : {}),
        ...(typeof siteId === "string" ? { siteId } : {}),
        ...(typeof batchId === "string" ? { batchId } : {}),
      },
      orderBy: { createdAt: "desc" },
      include: {
        performer: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    return res.json({ movements });
  } catch (error) {
    console.error("Get movements error:", error);
    return res.status(500).json({
      message: "Could not fetch stock movements",
    });
  }
};

// GET /api/movements/stock-on-hand
export const getStockOnHand = async (req: Request, res: Response) => {
  try {
    const userId = getUserId(req);
    const companyId = req.query.companyId;

    if (!userId) {
      return res.status(401).json({ message: "Authentication required" });
    }

    if (typeof companyId !== "string" || !companyId) {
      return res.status(400).json({ message: "companyId is required" });
    }

    const hasAccess = await hasCompanyAccess(userId, companyId);

    if (!hasAccess) {
      return res.status(403).json({
        message: "You do not have access to this company",
      });
    }

    const { itemId, siteId, batchId } = req.query;

    const result = await prisma.stockMovement.aggregate({
      where: {
        companyId,
        ...(typeof itemId === "string" ? { itemId } : {}),
        ...(typeof siteId === "string" ? { siteId } : {}),
        ...(typeof batchId === "string" ? { batchId } : {}),
      },
      _sum: {
        quantityDelta: true,
      },
    });

    return res.json({
      companyId,
      itemId: typeof itemId === "string" ? itemId : null,
      siteId: typeof siteId === "string" ? siteId : null,
      batchId: typeof batchId === "string" ? batchId : null,
      stockOnHand: result._sum.quantityDelta ?? 0,
    });
  } catch (error) {
    console.error("Stock on hand error:", error);
    return res.status(500).json({
      message: "Could not calculate stock on hand",
    });
  }
};

// Movements are append-only. No editing or deleting.
export const movementNotAllowed = (_req: Request, res: Response) => {
  return res.status(405).json({
    message: "Stock movements are append-only. Update and delete are not allowed.",
  });
};