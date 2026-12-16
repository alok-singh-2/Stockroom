
import prisma from "../../config/prisma";

export const createOrganisation = async (data: {
  name: string;
}) => {
  return prisma.company.create({
    data: {
      name: data.name,
    },
  });
};

export const getOrganisations = async () => {
  return prisma.company.findMany({
    orderBy: {
      createdAt: "desc",
    },
  });
};

export const getOrganisationById = async (id: string) => {
  return prisma.company.findUnique({
    where: { id },
  });
};
