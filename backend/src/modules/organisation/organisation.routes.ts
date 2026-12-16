
import { Router } from "express";
import {
  createOrganisationController,
  getOrganisationsController,
  getOrganisationByIdController,
} from "./organisation.controller";

const router = Router();

router.post("/", createOrganisationController);
router.get("/", getOrganisationsController);
router.get("/:id", getOrganisationByIdController);

export default router;
