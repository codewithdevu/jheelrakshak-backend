import { Queue } from "bullmq";
import { env } from "../config/env.js";
import { getQueueRedisConnection } from "../config/redis.js";

export const PROCESS_NEW_COMPLAINT_QUEUE = "PROCESS_NEW_COMPLAINT";

export interface ProcessComplaintJobData {
  complaintId: string;
  mongoId: string;
}

let complaintQueue: Queue<ProcessComplaintJobData> | null = null;

export function getComplaintQueue(): Queue<ProcessComplaintJobData> {
  if (!complaintQueue) {
    complaintQueue = new Queue<ProcessComplaintJobData>(
      PROCESS_NEW_COMPLAINT_QUEUE,
      {
        connection: getQueueRedisConnection(),
        prefix: env.BULLMQ_QUEUE_PREFIX,
        defaultJobOptions: {
          attempts: 3,
          backoff: {
            type: "exponential",
            delay: 2000,
          },
          removeOnComplete: 100,
          removeOnFail: 200,
        },
      }
    );
  }
  return complaintQueue;
}

export async function enqueueComplaintProcessing(
  data: ProcessComplaintJobData,
  options: { forceRequeue?: boolean } = {}
): Promise<void> {
  const queue = getComplaintQueue();
  if (options.forceRequeue && typeof queue.getJob === "function") {
    try {
      const existingJob = await queue.getJob(data.complaintId);
      if (existingJob) {
        const state = await existingJob.getState().catch(() => null);
        if (state === "failed" || state === "completed") {
          await existingJob.remove().catch(() => {});
        }
      }
    } catch {
      // Proceed to queue.add so deduplication still handles active/waiting jobs
    }
  }
  await queue.add(PROCESS_NEW_COMPLAINT_QUEUE, data, {
    jobId: data.complaintId,
  });
  console.log(
    `[Queue:${PROCESS_NEW_COMPLAINT_QUEUE}] Enqueued job for ${data.complaintId}`
  );
}

export async function closeComplaintQueue(): Promise<void> {
  if (complaintQueue) {
    const queue = complaintQueue;
    complaintQueue = null;
    await queue.close().catch(() => {});
  }
}
