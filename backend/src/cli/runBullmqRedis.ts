import 'dotenv/config';
import path from 'node:path';
import { QueueEvents } from 'bullmq';
import {
  createDataLoaderQueue,
  createRedisConnection,
  DATA_LOADER_QUEUE_NAME,
  enqueueDataLoadJob,
} from '../modules/data-loader/importQueue';
import { createDataLoaderWorker } from '../modules/data-loader/importWorker';
import { InMemoryImportStorage } from '../modules/data-loader/inMemoryStorage';

async function main() {
  const filePath = path.resolve(
    process.cwd(),
    process.env.IMPORT_FILE_PATH ?? '../data/GK_ITEM_EXPORT_19NOV.xlsx',
  );
  const reportDir = path.resolve(process.cwd(), process.env.IMPORT_REPORT_DIR ?? '../reports');
  const referenceDate = process.env.IMPORT_REFERENCE_DATE ?? '2026-12-15';

  const queueConn = createRedisConnection();
  const workerConn = createRedisConnection();
  const eventsConn = createRedisConnection();

  const storage = new InMemoryImportStorage();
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
      jobId: `bullmq-run1-${ts}`,
      companyId: 'greenkettle',
      filePath,
      performedBy: 'pratik.singh',
      referenceDate,
      reportDir,
    });
    const res1 = await job1.waitUntilFinished(queueEvents, 60_000);
    console.log('BullMQ Job 1 finished:', res1.report.summary);

    const job2 = await enqueueDataLoadJob(queue, {
      jobId: `bullmq-run2-${ts}`,
      companyId: 'greenkettle',
      filePath,
      performedBy: 'pratik.singh',
      referenceDate,
      reportDir,
    });
    const res2 = await job2.waitUntilFinished(queueEvents, 60_000);
    console.log('BullMQ Job 2 finished:', res2.report.summary);
    console.log('Snapshot after Job 2:', storage.getSnapshotCounts('greenkettle'));
  } finally {
    await worker.close();
    await queueEvents.close();
    await queue.close();
    await queueConn.quit();
    await workerConn.quit();
    await eventsConn.quit();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
