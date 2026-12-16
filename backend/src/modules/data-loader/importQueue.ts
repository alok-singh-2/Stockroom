import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { DataLoadJobPayload } from './types';

export const DATA_LOADER_QUEUE_NAME = 'stockroom-data-loader';

export function createRedisConnection(): IORedis {
  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    return new IORedis(redisUrl, {
      maxRetriesPerRequest: null,
    });
  }
  return new IORedis({
    host: process.env.REDIS_HOST ?? '127.0.0.1',
    port: Number(process.env.REDIS_PORT ?? 6379),
    maxRetriesPerRequest: null,
  });
}

export function createDataLoaderQueue(connection?: IORedis): Queue<DataLoadJobPayload> {
  return new Queue<DataLoadJobPayload>(DATA_LOADER_QUEUE_NAME, {
    connection: (connection ?? createRedisConnection()) as unknown as import('bullmq').ConnectionOptions,
    defaultJobOptions: {
      removeOnComplete: false,
      removeOnFail: false,
      attempts: 1,
    },
  });
}

export async function enqueueDataLoadJob(
  queue: Queue<DataLoadJobPayload>,
  payload: DataLoadJobPayload,
) {
  return queue.add('load-client-export', payload, {
    jobId: payload.jobId,
  });
}
