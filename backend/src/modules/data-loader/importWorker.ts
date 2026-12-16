import { Job, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { runDataLoad, RunDataLoadResult } from './idempotentLoader';
import { createRedisConnection, DATA_LOADER_QUEUE_NAME } from './importQueue';
import { InMemoryImportStorage } from './inMemoryStorage';
import { DataLoadJobPayload, ImportStoragePort } from './types';

export async function processDataLoadJob(
  job: Pick<Job<DataLoadJobPayload>, 'id' | 'data'>,
  storage: ImportStoragePort,
  logger: Pick<Console, 'log'> = console,
): Promise<RunDataLoadResult> {
  const payload: DataLoadJobPayload = {
    ...job.data,
    jobId: job.data.jobId || String(job.id ?? 'manual-job'),
  };
  return runDataLoad(payload, storage, logger);
}

export function createDataLoaderWorker(
  storage: ImportStoragePort = new InMemoryImportStorage(),
  connection?: IORedis,
  logger: Pick<Console, 'log'> = console,
): Worker<DataLoadJobPayload, RunDataLoadResult> {
  return new Worker<DataLoadJobPayload, RunDataLoadResult>(
    DATA_LOADER_QUEUE_NAME,
    async (job) => processDataLoadJob(job, storage, logger),
    {
      connection: (connection ?? createRedisConnection()) as unknown as import('bullmq').ConnectionOptions,
      concurrency: 1,
    },
  );
}
