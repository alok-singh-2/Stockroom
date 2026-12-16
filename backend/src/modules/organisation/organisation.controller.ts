
import { Request, Response } from "express";
import {
  createOrganisation,
  getOrganisations,
  getOrganisationById,
} from "./organisation.service";

export const createOrganisationController = async (
  req: Request,
  res: Response
) => {
  const { name } = req.body ?? {};

  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({
      message: "Organisation name is required",
    });
  }

  const organisation = await createOrganisation({
    name: name.trim(),
  });

  return res.status(201).json({
    message: "Organisation created successfully",
    data: organisation,
  });
};

export const getOrganisationsController = async (
  req: Request,
  res: Response
) => {
  const organisations = await getOrganisations();

  return res.status(200).json({
    data: organisations,
  });
};

export const getOrganisationByIdController = async (
  req: Request,
  res: Response
) => {
  const id = req.params.id;

if (typeof id !== "string") {
  return res.status(400).json({
    message: "Invalid organisation ID",
  });
}

const organisation = await getOrganisationById(id);

  if (!organisation) {
    return res.status(404).json({
      message: "Organisation not found",
    });
  }

  return res.status(200).json({
    data: organisation,
  });
};
