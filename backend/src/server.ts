import 'dotenv/config';
import path from 'node:path';
import express, { Express, RequestHandler } from 'express';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import {
  AuthenticatedRequest,
  createBearerAuthMiddleware,
  MembershipVerifier,
  resolveAuthSecret,
} from './lib/auth';
import { createPrismaClient } from './lib/prisma';
import { createV1AuthRouter } from './modules/auth/v1AuthRouter';
import { bootstrapGreenkettleCompany } from './modules/data-loader/bootstrapGreenkettle';
import {
  createDataLoaderQueue,
  createRedisConnection,
} from './modules/data-loader/importQueue';
import { createDataLoaderWorker } from './modules/data-loader/importWorker';
import { InMemoryImportStorage } from './modules/data-loader/inMemoryStorage';
import { PrismaImportStorage } from './modules/data-loader/prismaStorage';
import { createDataLoaderRouter } from './modules/data-loader/router';
import { DataLoadJobPayload, ImportStoragePort } from './modules/data-loader/types';
import { InMemoryInventoryStore } from './modules/inventory/inMemoryInventoryStore';
import { PrismaInventoryStore } from './modules/inventory/prismaInventoryStore';
import { InventoryStorePort, StockUpdateListener } from './modules/inventory/types';
import {
  createPurchaseOrdersRouter,
  createReceiptsRouter,
} from './modules/receiving/router';
import { createStockRouter } from './modules/stock/stockRouter';

const PORT = Number(process.env.PORT ?? 3000);
const DEFAULT_FILE_PATH = path.resolve(
  __dirname,
  '../../data/GK_ITEM_EXPORT_19NOV.xlsx',
);
const REPORT_DIR = path.resolve(__dirname, '../../reports');
const PUBLIC_DIR = path.resolve(__dirname, '../public');

export interface CreateAppOptions {
  storage?: ImportStoragePort;
  inventoryStore?: InventoryStorePort;
  onStockUpdated?: StockUpdateListener;
  queue?: Pick<Queue<DataLoadJobPayload>, 'add'> | null;
  authMiddleware?: RequestHandler;
  authSecret?: string;
  verifyMembership?: MembershipVerifier;
  enableDevPreviewAuth?: boolean;
  defaultFilePath?: string;
  reportDir?: string;
}

export async function createApp(options: CreateAppOptions = {}): Promise<Express> {
  const app = express();
  const usePostgres =
    !options.storage &&
    !options.inventoryStore &&
    Boolean(process.env.DATABASE_URL) &&
    process.env.USE_IN_MEMORY !== 'true';

  let storage: ImportStoragePort;
  let inventoryStore: InventoryStorePort;
  let companyId = 'greenkettle';
  let userId = 'pratik.singh';
  let verifyMembership = options.verifyMembership;
  let closePrisma: (() => Promise<void>) | undefined;

  if (usePostgres) {
    const { prisma, pool } = createPrismaClient();
    const boot = await bootstrapGreenkettleCompany(prisma);
    companyId = boot.companyId;
    userId = boot.loaderUserId;
    storage = new PrismaImportStorage(prisma);
    inventoryStore = new PrismaInventoryStore(prisma);
    if (!verifyMembership) {
      verifyMembership = (sub, compId) => inventoryStore.verifyMembership(sub, compId);
    }
    closePrisma = async () => {
      await prisma.$disconnect();
      await pool.end();
    };
  } else {
    storage = options.storage ?? new InMemoryImportStorage();
    inventoryStore = options.inventoryStore ?? new InMemoryInventoryStore();
    if (options.inventoryStore && !verifyMembership) {
      verifyMembership = (sub, compId) => inventoryStore.verifyMembership(sub, compId);
    }
  }

  const enableDevPreviewAuth =
    options.enableDevPreviewAuth ?? process.env.ENABLE_DEV_PREVIEW_AUTH === 'true';

  if (enableDevPreviewAuth && process.env.NODE_ENV === 'production') {
    throw new Error('ENABLE_DEV_PREVIEW_AUTH cannot be enabled in production');
  }

  if (
    enableDevPreviewAuth &&
    !usePostgres &&
    !options.inventoryStore &&
    inventoryStore instanceof InMemoryInventoryStore
  ) {
    inventoryStore.seedDefaultGreenkettlePreview();
  }

  let authMode: 'bearer' | 'dev-preview' | 'custom' = 'bearer';
  let authMiddleware: RequestHandler;

  const authSecret = resolveAuthSecret(options.authSecret);

  if (options.authMiddleware) {
    authMiddleware = options.authMiddleware;
    authMode = 'custom';
  } else if (enableDevPreviewAuth) {
    authMode = 'dev-preview';
    authMiddleware = (req, _res, next) => {
      (req as AuthenticatedRequest).auth = {
        userId,
        companyId,
        role: 'WAREHOUSE_MANAGER',
      };
      next();
    };
  } else {
    authMiddleware = createBearerAuthMiddleware({
      secret: authSecret,
      verifyMembership,
    });
  }

  let queue: Pick<Queue<DataLoadJobPayload>, 'add'> | undefined;
  let ownedQueue: Queue<DataLoadJobPayload> | undefined;
  let ownedWorker: Worker<DataLoadJobPayload> | undefined;
  let queueConn: IORedis | undefined;
  let workerConn: IORedis | undefined;

  if (options.queue === null) {
    queue = undefined;
  } else if (options.queue !== undefined) {
    queue = options.queue;
  } else if (
    (process.env.REDIS_URL || process.env.REDIS_HOST) &&
    process.env.USE_SYNC_IMPORT !== 'true'
  ) {
    queueConn = createRedisConnection();
    workerConn = createRedisConnection();
    try {
      await queueConn.ping();
      ownedQueue = createDataLoaderQueue(queueConn);
      ownedWorker = createDataLoaderWorker(storage, workerConn);
      await ownedWorker.waitUntilReady();
      queue = ownedQueue;
    } catch (err) {
      await ownedWorker?.close().catch(() => undefined);
      await ownedQueue?.close().catch(() => undefined);
      await queueConn.quit().catch(() => undefined);
      await workerConn.quit().catch(() => undefined);
      await closePrisma?.().catch(() => undefined);
      throw new Error(
        `Failed to connect to Redis for BullMQ data-loader queue: ${(err as Error).message}. Set USE_SYNC_IMPORT=true to run synchronous imports without Redis.`,
      );
    }
  }

  app.locals.close = async () => {
    await ownedWorker?.close();
    await ownedQueue?.close();
    await queueConn?.quit();
    await workerConn?.quit();
    await closePrisma?.();
  };

  app.use(express.json());

  app.get('/api/v1/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'stockroom-backend',
      storage:
        storage instanceof PrismaImportStorage ? 'postgresql' : 'in-memory',
      queueMode: queue ? 'bullmq' : 'sync',
      authMode,
    });
  });

  app.use('/api/v1/auth/me', authMiddleware);
  app.use('/api/v1/auth', createV1AuthRouter({ store: inventoryStore, authSecret }));
  app.use('/api/v1/purchase-orders', authMiddleware, createPurchaseOrdersRouter({ store: inventoryStore }));
  app.use(
    '/api/v1/receipts',
    authMiddleware,
    createReceiptsRouter({ store: inventoryStore, onStockUpdated: options.onStockUpdated }),
  );
  app.use('/api/v1', authMiddleware, createStockRouter({ store: inventoryStore }));

  app.get('/api/v1/imports/snapshot', authMiddleware, async (req, res) => {
    const auth = (req as AuthenticatedRequest).auth;
    if (!auth?.companyId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (storage instanceof PrismaImportStorage) {
      res.json(await storage.getDbSnapshotCounts(auth.companyId));
      return;
    }
    if (storage instanceof InMemoryImportStorage) {
      res.json(storage.getSnapshotCounts(auth.companyId));
      return;
    }
    res.json({
      suppliers: 0,
      items: 0,
      batches: 0,
      movements: 0,
      totalStockUnits: 0,
    });
  });

  app.use(
    '/api/v1/imports',
    authMiddleware,
    createDataLoaderRouter({
      storage,
      queue,
      defaultFilePath:
        options.defaultFilePath ??
        (process.env.IMPORT_FILE_PATH
          ? path.resolve(process.cwd(), process.env.IMPORT_FILE_PATH)
          : DEFAULT_FILE_PATH),
      reportDir:
        options.reportDir ??
        (process.env.IMPORT_REPORT_DIR
          ? path.resolve(process.cwd(), process.env.IMPORT_REPORT_DIR)
          : REPORT_DIR),
    }),
  );

  app.use(express.static(PUBLIC_DIR));

  return app;
}

if (require.main === module) {
  createApp()
    .then((app) => {
      const server = app.listen(PORT, () => {
        console.log(`StockRoom Data Loader running at http://localhost:${PORT}`);
      });
      const shutdown = async () => {
        server.close();
        await (app.locals.close as (() => Promise<void>) | undefined)?.();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
