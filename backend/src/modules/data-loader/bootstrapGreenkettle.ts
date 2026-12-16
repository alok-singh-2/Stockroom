import { PrismaClient, SiteType } from '../../../generated/prisma/client';

export const GREENKETTLE_COMPANY_ID = 'greenkettle';

export const GREENKETTLE_SITES: ReadonlyArray<{
  code: string;
  name: string;
  siteType: SiteType;
}> = [
  { code: 'S01', name: 'College Road Store (S01)', siteType: 'PHARMACY' },
  { code: 'S02', name: 'Gangapur Road Store (S02)', siteType: 'PHARMACY' },
  { code: 'S03', name: 'Indira Nagar Store (S03)', siteType: 'PHARMACY' },
  { code: 'S04', name: 'Nashik Road Store (S04)', siteType: 'PHARMACY' },
  { code: 'S05', name: 'Panchavati Store (S05)', siteType: 'PHARMACY' },
  { code: 'S06', name: 'Cidco Store (S06)', siteType: 'PHARMACY' },
  { code: 'WH', name: 'Satpur Central Warehouse (WH)', siteType: 'WAREHOUSE' },
];

export async function bootstrapGreenkettleCompany(prisma: PrismaClient): Promise<{
  companyId: string;
  loaderUserId: string;
}> {
  await prisma.company.upsert({
    where: { id: GREENKETTLE_COMPANY_ID },
    update: {},
    create: {
      id: GREENKETTLE_COMPANY_ID,
      name: 'Greenkettle Pharmacy Group',
      status: 'ACTIVE',
    },
  });

  for (const site of GREENKETTLE_SITES) {
    await prisma.site.upsert({
      where: {
        companyId_code: {
          companyId: GREENKETTLE_COMPANY_ID,
          code: site.code,
        },
      },
      update: { name: site.name, siteType: site.siteType },
      create: {
        companyId: GREENKETTLE_COMPANY_ID,
        code: site.code,
        name: site.name,
        siteType: site.siteType,
      },
    });
  }

  const user = await prisma.user.upsert({
    where: { email: 'pratik.singh@greenkettle.local' },
    update: {},
    create: {
      email: 'pratik.singh@greenkettle.local',
      passwordHash: 'dev-placeholder-not-for-login',
      name: 'Pratik Singh',
      isActive: true,
    },
  });

  await prisma.companyMembership.upsert({
    where: {
      companyId_userId: {
        companyId: GREENKETTLE_COMPANY_ID,
        userId: user.id,
      },
    },
    update: {},
    create: {
      companyId: GREENKETTLE_COMPANY_ID,
      userId: user.id,
      role: 'WAREHOUSE_MANAGER',
      isActive: true,
    },
  });

  return {
    companyId: GREENKETTLE_COMPANY_ID,
    loaderUserId: user.id,
  };
}
