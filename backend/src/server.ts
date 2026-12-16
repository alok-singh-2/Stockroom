import 'dotenv/config';
import path from 'node:path';
import express from 'express';
import { createPrismaClient } from './lib/prisma';
import { bootstrapGreenkettleCompany } from './modules/data-loader/bootstrapGreenkettle';
import { InMemoryImportStorage } from './modules/data-loader/inMemoryStorage';
import { PrismaImportStorage } from './modules/data-loader/prismaStorage';
import { AuthenticatedRequest, createDataLoaderRouter } from './modules/data-loader/router';

const PORT = Number(process.env.PORT ?? 3000);
const DEFAULT_FILE_PATH = path.resolve(
  __dirname,
  '../../data/GK_ITEM_EXPORT_19NOV.xlsx',
);
const REPORT_DIR = path.resolve(__dirname, '../../reports');
const PUBLIC_DIR = path.resolve(__dirname, '../public');

export async function createApp() {
  const app = express();
  const usePostgres = Boolean(process.env.DATABASE_URL) && process.env.USE_IN_MEMORY !== 'true';

  let storage: InMemoryImportStorage | PrismaImportStorage;
  let companyId = 'greenkettle';
  let userId = 'pratik.singh';

  if (usePostgres) {
    const { prisma } = createPrismaClient();
    const boot = await bootstrapGreenkettleCompany(prisma);
    companyId = boot.companyId;
    userId = boot.loaderUserId;
    storage = new PrismaImportStorage(prisma);
  } else {
    storage = new InMemoryImportStorage();
  }

  app.use(express.json());

  // Local preview auth stub until Alok's auth middleware (POST /api/v1/auth/login) lands
  app.use((req, _res, next) => {
    (req as AuthenticatedRequest).auth = {
      userId,
      companyId,
      role: 'WAREHOUSE_MANAGER',
    };
    next();
  });

  app.get('/api/v1/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'stockroom-backend',
      storage: usePostgres ? 'postgresql' : 'in-memory',
      companyId,
    });
  });

  app.get('/api/v1/imports/snapshot', async (_req, res) => {
    if (storage instanceof PrismaImportStorage) {
      res.json(await storage.getDbSnapshotCounts(companyId));
      return;
    }
    res.json(storage.getSnapshotCounts(companyId));
  });

  app.use(
    '/api/v1/imports',
    createDataLoaderRouter({
      storage,
      defaultFilePath: process.env.IMPORT_FILE_PATH
        ? path.resolve(process.cwd(), process.env.IMPORT_FILE_PATH)
        : DEFAULT_FILE_PATH,
      reportDir: process.env.IMPORT_REPORT_DIR
        ? path.resolve(process.cwd(), process.env.IMPORT_REPORT_DIR)
        : REPORT_DIR,
    }),
  );

  app.use(express.static(PUBLIC_DIR));

  return app;
}

if (require.main === module) {
  createApp()
    .then((app) => {
      app.listen(PORT, () => {
        console.log(`StockRoom Data Loader preview running at http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
