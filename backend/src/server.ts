import 'dotenv/config';
import path from 'node:path';
import express from 'express';
import { InMemoryImportStorage } from './modules/data-loader/inMemoryStorage';
import { AuthenticatedRequest, createDataLoaderRouter } from './modules/data-loader/router';

const PORT = Number(process.env.PORT ?? 3000);
const DEFAULT_FILE_PATH = path.resolve(
  __dirname,
  '../../data/GK_ITEM_EXPORT_19NOV.xlsx',
);
const REPORT_DIR = path.resolve(__dirname, '../../reports');
const PUBLIC_DIR = path.resolve(__dirname, '../public');

export function createApp() {
  const app = express();
  const storage = new InMemoryImportStorage();

  app.use(express.json());

  // Local preview auth stub until Alok's auth middleware (POST /api/v1/auth/login) lands
  app.use((req, _res, next) => {
    (req as AuthenticatedRequest).auth = {
      userId: 'pratik.singh',
      companyId: 'greenkettle',
      role: 'WAREHOUSE_MANAGER',
    };
    next();
  });

  app.get('/api/v1/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'stockroom-backend',
      companyId: 'greenkettle',
    });
  });

  app.get('/api/v1/imports/snapshot', (_req, res) => {
    res.json(storage.getSnapshotCounts('greenkettle'));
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
  const app = createApp();
  app.listen(PORT, () => {
    console.log(`StockRoom Data Loader preview running at http://localhost:${PORT}`);
  });
}
