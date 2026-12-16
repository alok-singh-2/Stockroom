import 'dotenv/config';
import path from 'node:path';
import { QueueEvents } from 'bullmq';
import { createPrismaClient } from '../lib/prisma';
import { bootstrapGreenkettleCompany } from '../modules/data-loader/bootstrapGreenkettle';
import {
  createDataLoaderQueue,
  createRedisConnection,
  DATA_LOADER_QUEUE_NAME,
  enqueueDataLoadJob,
} from '../modules/data-loader/importQueue';
import { createDataLoaderWorker } from '../modules/data-loader/importWorker';
import { PrismaImportStorage } from '../modules/data-loader/prismaStorage';

async function main() {
  const filePath = path.resolve(
    process.cwd(),
    process.env.IMPORT_FILE_PATH ?? '../data/GK_ITEM_EXPORT_19NOV.xlsx',
  );
  const reportDir = path.resolve(process.cwd(), process.env.IMPORT_REPORT_DIR ?? '../reports');
  const referenceDate = process.env.IMPORT_REFERENCE_DATE ?? '2026-12-15';

  const { prisma, pool } = createPrismaClient();
  const { companyId, loaderUserId } = await bootstrapGreenkettleCompany(prisma);
  const storage = new PrismaImportStorage(prisma);

  const queueConn = createRedisConnection();
  const workerConn = createRedisConnection();
  const eventsConn = createRedisConnection();

  const queue = createDataLoaderQueue(queueConn);
  const queueEvents = new QueueEvents(DATA_LOADER_QUEUE_NAME, {
    connection: eventsConn as unknown as import('bullmq').ConnectionOptions,
  });
  const worker = createDataLoaderWorker(storage, workerConn);

  await queueEvents.waitUntilReady();
  await worker.waitUntilReady();

  const ts = Date.now();

  try {
    const job1 = await enqueueDataLoadJob(queue, {
      jobId: `pg-bullmq-run1-${ts}`,
      companyId,
      filePath,
      performedBy: loaderUserId,
      referenceDate,
      reportDir,
    });
    const res1 = await job1.waitUntilFinished(queueEvents, 120_000);
    console.log('BullMQ + Postgres Job 1 finished:', res1.report.summary);
    console.log('Postgres Snapshot after Job 1:', await storage.getDbSnapshotCounts(companyId));

    const job2 = await enqueueDataLoadJob(queue, {
      jobId: `pg-bullmq-run2-${ts}`,
      companyId,
      filePath,
      performedBy: loaderUserId,
      referenceDate,
      reportDir,
    });
    const res2 = await job2.waitUntilFinished(queueEvents, 120_000);
    console.log('BullMQ + Postgres Job 2 finished:', res2.report.summary);
    console.log('Postgres Snapshot after Job 2:', await storage.getDbSnapshotCounts(companyId));
  } finally {
    await worker.close();
    await queueEvents.close();
    await queue.close();
    await queueConn.quit();
    await workerConn.quit();
    await eventsConn.quit();
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
