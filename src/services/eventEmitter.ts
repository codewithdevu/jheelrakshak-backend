import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { Redis } from "ioredis";
import { getQueueRedisConnection } from "../config/redis.js";

export const EVENTS_CHANNEL = "jheelrakshak:events";

export type ComplaintEventName =
  | "complaint.received"
  | "complaint.assigned"
  | "complaint.manual_review_required"
  | "complaint.processing_failed"
  | "complaint.status_updated";

export interface ComplaintEventPayload {
  eventId?: string;
  complaintId: string;
  mongoId: string;
  citizenId?: string | null;
  wardId?: string | null;
  assignedOfficer?: string | null;
  status?: string;
  reason?: string;
  timestamp: string;
}

export async function publishEventWithFallback(
  redis: Pick<Redis, "status" | "publish">,
  channel: string,
  message: string,
  onFallback: () => void,
  timeoutMs = 2000
): Promise<"redis" | "fallback"> {
  if (redis.status === "end") {
    onFallback();
    return "fallback";
  }

  let timer: NodeJS.Timeout | undefined;
  let fallbackTriggered = false;
  const triggerFallbackOnce = () => {
    if (!fallbackTriggered) {
      fallbackTriggered = true;
      onFallback();
    }
  };

  let publishPromise: Promise<number>;
  try {
    publishPromise = Promise.resolve(redis.publish(channel, message));
  } catch {
    triggerFallbackOnce();
    return "fallback";
  }

  // Prevent unhandled rejection if publish rejects after timeout has already won
  publishPromise.catch(() => {});

  try {
    await Promise.race([
      publishPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Redis publish timeout")),
          timeoutMs
        );
        timer.unref();
      }),
    ]);
    return "redis";
  } catch {
    triggerFallbackOnce();
    return "fallback";
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

class ComplaintEventBus extends EventEmitter {
  emitComplaintEvent(
    event: ComplaintEventName,
    payload: ComplaintEventPayload
  ): void {
    const enrichedPayload: ComplaintEventPayload = {
      ...payload,
      eventId: payload.eventId ?? crypto.randomUUID(),
    };

    this.emit(event, enrichedPayload);
    console.log(`[Event:${event}]`, JSON.stringify(enrichedPayload));

    try {
      const redis = getQueueRedisConnection();
      void publishEventWithFallback(
        redis,
        EVENTS_CHANNEL,
        JSON.stringify({ event, payload: enrichedPayload }),
        () => {
          // Local listeners already received via this.emit above
        }
      );
    } catch {
      // Redis pub/sub optional in unit tests
    }
  }
}

export const complaintEventBus = new ComplaintEventBus();
