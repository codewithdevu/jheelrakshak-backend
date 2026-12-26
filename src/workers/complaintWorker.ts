import { Job, Worker } from "bullmq";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import {
  closeRedisConnections,
  getWorkerRedisConnection,
} from "../config/redis.js";
import { Complaint } from "../models/Complaint.js";
import { Notification } from "../models/Notification.js";
import { User } from "../models/User.js";
import {
  enqueueComplaintProcessing,
  PROCESS_NEW_COMPLAINT_QUEUE,
  ProcessComplaintJobData,
} from "../queues/complaintQueue.js";
import { detectPotentialDuplicate } from "../services/duplicateService.js";
import { complaintEventBus } from "../services/eventEmitter.js";
import { calculateComplaintPriority } from "../services/priorityService.js";
import {
  isWithinUdaipurJurisdiction,
  resolveManualReviewClassification,
  type ManualReviewCode,
} from "../services/jurisdiction.js";
import {
  lookupWardRouting,
  type WardRoutingResult,
} from "../services/wardLookupService.js";

const STALE_PROCESSING_MS = 5 * 60 * 1000;

export async function processComplaintJob(
  data: ProcessComplaintJobData
): Promise<{ status: "assigned" | "manual_review" | "skipped" }> {
  const staleCutoff = new Date(Date.now() - STALE_PROCESSING_MS);

  // Atomic claim for idempotency under concurrent job execution & crash recovery
  const complaint = await Complaint.findOneAndUpdate(
    {
      _id: data.mongoId,
      $or: [
        { processingStatus: { $in: ["queued", "failed"] } },
        {
          processingStatus: "processing",
          processingStartedAt: { $lt: staleCutoff },
        },
      ],
    },
    {
      $set: {
        processingStatus: "processing",
        processingStartedAt: new Date(),
      },
    },
    { returnDocument: "after" }
  );

  if (!complaint) {
    const existing = await Complaint.findById(data.mongoId)
      .select("_id processingStatus")
      .lean();
    if (!existing) {
      throw new Error(`Complaint not found: ${data.mongoId}`);
    }
    return { status: "skipped" };
  }

  const [longitude, latitude] = complaint.location.coordinates;

  // Step 4: Identify configured ward or illustrative demo zone using Turf.js
  let routing: WardRoutingResult = {
    ward: null,
    isDemoFallback: false,
    isDemoZone: false,
    hasConfiguredWards: false,
    hasActiveWards: false,
    isOutsideJurisdiction: !isWithinUdaipurJurisdiction(latitude, longitude),
  };
  let wardLookupFailed = false;
  try {
    routing = await lookupWardRouting(latitude, longitude);
  } catch (lookupErr) {
    wardLookupFailed = true;
    console.error(
      `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Ward lookup error for ${complaint.complaintId}:`,
      lookupErr instanceof Error ? lookupErr.message : "Unknown lookup error"
    );
  }

  const ward = routing.ward;
  const isOutsideJurisdiction =
    routing.isOutsideJurisdiction ??
    (!ward && !isWithinUdaipurJurisdiction(latitude, longitude));
  complaint.isDemoWardFallback = routing.isDemoFallback;
  complaint.isDemoZone = routing.isDemoZone;
  complaint.isOutsideJurisdiction = isOutsideJurisdiction;

  let wardLookupMessage = "No matching ward polygon found";
  if (wardLookupFailed) {
    wardLookupMessage = "Ward geometry lookup failed during processing";
  } else if (routing.isDemoFallback && ward) {
    wardLookupMessage = `Matched illustrative demonstration zone fallback: ${ward.name} (${ward.code}); not an official municipal ward`;
  } else if (ward && routing.isDemoZone) {
    wardLookupMessage = `Matched demonstration zone ${ward.name} (${ward.code})`;
  } else if (ward) {
    wardLookupMessage = `Matched ward ${ward.name} (${ward.code})`;
  } else if (routing.hasConfiguredWards && !routing.hasActiveWards) {
    wardLookupMessage =
      "All configured database wards are currently inactive; skipped demo fallback";
  } else if (isOutsideJurisdiction) {
    wardLookupMessage =
      "Coordinates lie outside Udaipur municipal jurisdiction";
  }

  complaint.processingHistory.push({
    step: "ward_lookup",
    status: wardLookupFailed ? "failed" : "success",
    message: wardLookupMessage,
    timestamp: new Date(),
  });

  // Step 5: Rule-based priority
  const priorityResult = calculateComplaintPriority(complaint.category);
  complaint.priority = priorityResult.priority;
  complaint.priorityReason = priorityResult.reason;
  complaint.processingHistory.push({
    step: "priority_calculation",
    status: "success",
    message: `${priorityResult.priority}: ${priorityResult.reason}`,
    timestamp: new Date(),
  });

  // Step 6: Duplicate detection
  const dupResult = await detectPotentialDuplicate(
    complaint._id as mongoose.Types.ObjectId,
    complaint.category,
    longitude,
    latitude
  );
  complaint.isPotentialDuplicate = dupResult.isPotentialDuplicate;
  complaint.duplicateOf = dupResult.duplicateOf;
  complaint.duplicateDetectionReason = dupResult.duplicateDetectionReason;
  complaint.processingHistory.push({
    step: "duplicate_detection",
    status: "success",
    message: dupResult.isPotentialDuplicate
      ? dupResult.duplicateDetectionReason
      : "No recent nearby duplicate found",
    timestamp: new Date(),
  });

  // Step 7: Find and validate assigned officer (never assign from in-memory DEMO_WARDS fallback)
  let validOfficerId: mongoose.Types.ObjectId | null = null;
  let manualReason: string | undefined;
  let manualReviewCode: ManualReviewCode = "awaiting_manual_review";

  if (wardLookupFailed) {
    const classified = resolveManualReviewClassification({
      lookupFailed: true,
      hasConfiguredWards: routing.hasConfiguredWards,
      hasActiveWards: routing.hasActiveWards,
      matchedWard: false,
      isDemoFallback: false,
      isOutsideJurisdiction,
      hasValidOfficer: false,
    });
    manualReviewCode = classified.code;
    manualReason = classified.reason;
  } else if (!ward && routing.hasConfiguredWards && !routing.hasActiveWards) {
    manualReviewCode = "all_wards_inactive";
    manualReason =
      "All configured database wards are currently inactive; awaiting administrative review";
  } else if (!ward && isOutsideJurisdiction) {
    const classified = resolveManualReviewClassification({
      hasConfiguredWards: routing.hasConfiguredWards,
      hasActiveWards: routing.hasActiveWards,
      matchedWard: false,
      isDemoFallback: false,
      isOutsideJurisdiction: true,
      hasValidOfficer: false,
    });
    manualReviewCode = classified.code;
    manualReason = classified.reason;
  } else if (!ward && !routing.hasConfiguredWards) {
    manualReviewCode = "no_wards_configured";
    manualReason =
      "No official municipal wards are configured in the database; awaiting administrative review";
  } else if (!ward) {
    manualReviewCode = "outside_jurisdiction";
    manualReason = "Coordinates fall outside all configured ward polygons";
  } else if (routing.isDemoFallback) {
    manualReviewCode = "demo_fallback";
    manualReason = `Matched illustrative demonstration zone fallback (${ward.name}); no official municipal ward or assigned officer configured`;
  } else if (!ward.assignedOfficer) {
    manualReviewCode = "no_assigned_officer";
    manualReason = `${routing.isDemoZone ? "Demonstration zone" : "Ward"} ${ward.name} has no assigned officer`;
  } else {
    const officer = await User.findById(ward.assignedOfficer).select(
      "_id role assignedWard isActive"
    );
    if (
      !officer ||
      officer.role !== "officer" ||
      officer.isActive === false ||
      (officer.assignedWard &&
        ward._id &&
        officer.assignedWard.toString() !== ward._id)
    ) {
      manualReviewCode = "no_assigned_officer";
      manualReason =
        officer?.isActive === false
          ? `Assigned officer for ${routing.isDemoZone ? "demonstration zone" : "ward"} ${ward.name} is deactivated`
          : `Assigned user for ${routing.isDemoZone ? "demonstration zone" : "ward"} ${ward.name} is missing, not an officer, or assigned to another ward`;
    } else {
      validOfficerId = officer._id as mongoose.Types.ObjectId;
    }
  }

  if (ward && ward._id) {
    complaint.wardId = new mongoose.Types.ObjectId(ward._id);
  }

  if (validOfficerId) {
    complaint.assignedOfficer = validOfficerId;
    complaint.assignmentStatus = "assigned";
    complaint.assignedAt = new Date();
    complaint.requiresManualAssignment = false;
    complaint.manualReviewCode = null;
    complaint.processingStatus = "completed";
    complaint.processingHistory.push({
      step: "officer_assignment",
      status: "success",
      message: `Assigned to officer ${validOfficerId.toString()}`,
      timestamp: new Date(),
    });
    await complaint.save();

    await Notification.findOneAndUpdate(
      {
        recipientId: validOfficerId,
        complaintId: complaint._id,
        type: "complaint_assigned",
      },
      {
        $setOnInsert: {
          title: `New ${complaint.priority.toUpperCase()} Priority Assignment`,
          message: `Complaint ${complaint.complaintId} (${complaint.category}) has been assigned to your ward.`,
          isRead: false,
        },
      },
      { upsert: true, returnDocument: "after" }
    );

    complaintEventBus.emitComplaintEvent("complaint.assigned", {
      complaintId: complaint.complaintId,
      mongoId: complaint._id.toString(),
      citizenId: complaint.citizenId.toString(),
      wardId: ward?._id ?? null,
      assignedOfficer: validOfficerId.toString(),
      timestamp: new Date().toISOString(),
    });

    return { status: "assigned" };
  }

  // Admin fallback: MANUAL_REVIEW
  complaint.assignedOfficer = null;
  complaint.assignmentStatus = "manual_review";
  complaint.requiresManualAssignment = true;
  complaint.manualReviewReason = manualReason;
  complaint.manualReviewCode = manualReviewCode;
  complaint.processingStatus = "completed";
  complaint.processingHistory.push({
    step: "officer_assignment",
    status: "skipped",
    message: manualReason,
    timestamp: new Date(),
  });
  await complaint.save();

  const admins = await User.find({ role: "admin" }).select("_id").lean();
  for (const admin of admins) {
    await Notification.findOneAndUpdate(
      {
        recipientId: admin._id,
        complaintId: complaint._id,
        type: "manual_review_required",
      },
      {
        $setOnInsert: {
          title: "Manual Review Required",
          message: `Manual review required for ${complaint.complaintId}: ${manualReason}`,
          isRead: false,
        },
      },
      { upsert: true, returnDocument: "after" }
    );
  }

  complaintEventBus.emitComplaintEvent("complaint.manual_review_required", {
    complaintId: complaint.complaintId,
    mongoId: complaint._id.toString(),
    citizenId: complaint.citizenId?.toString?.() ?? null,
    wardId: ward?._id ?? null,
    reason: manualReason,
    timestamp: new Date().toISOString(),
  });

  return { status: "manual_review" };
}

      export interface StartComplaintWorkerOptions {
    concurrency?: number;
    connection?: ReturnType<typeof getWorkerRedisConnection>;
    workerFactory?: (
      queueName: string,
      processor: (
        job: Job<ProcessComplaintJobData>
      ) => Promise<{ status: "assigned" | "manual_review" | "skipped" }>,
      opts: {
        connection: ReturnType<typeof getWorkerRedisConnection>;
        prefix: string;
        concurrency: number;
      }
  ) => Worker<ProcessComplaintJobData>;
}

let activeWorker: Worker<ProcessComplaintJobData> | null = null;

export function getActiveComplaintWorker(): Worker<ProcessComplaintJobData> | null {
  return activeWorker;
}

export function startComplaintWorker(
  options: StartComplaintWorkerOptions = {}
): Worker<ProcessComplaintJobData> {
  if (activeWorker) {
    console.warn(
      `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Worker already running; reusing active instance`
    );
    return activeWorker;
  }

  const concurrency = options.concurrency ?? 5;
  const processor = async (job: Job<ProcessComplaintJobData>) => {
    return processComplaintJob(job.data);
  };
  const workerOpts = {
    connection: options.connection ?? getWorkerRedisConnection(),
    prefix: env.BULLMQ_QUEUE_PREFIX,
    concurrency,
  };

  const worker = options.workerFactory
    ? options.workerFactory(PROCESS_NEW_COMPLAINT_QUEUE, processor, workerOpts)
    : new Worker<ProcessComplaintJobData>(
      PROCESS_NEW_COMPLAINT_QUEUE,
      processor,
      workerOpts
    );

  activeWorker = worker;

  worker.on("completed", (job, result) => {
    console.log(
      `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Job ${job.id} completed:`,
      result
    );
  });

  worker.on("error", (err) => {
    console.error(
      `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Worker error:`,
      err.message
    );
  });

  worker.on("failed", async (job, err) => {
    console.error(
      `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Job ${job?.id} failed:`,
      err.message
    );
    if (job?.data?.mongoId) {
      const maxAttempts = job.opts?.attempts ?? 1;
      const attemptsMade = job.attemptsMade ?? maxAttempts;
      const isFinalFailure = attemptsMade >= maxAttempts;

      await Complaint.findByIdAndUpdate(job.data.mongoId, {
        processingStatus: isFinalFailure ? "failed" : "queued",
        $push: {
          processingHistory: {
            step: "worker_execution",
            status: "failed",
            message: isFinalFailure
              ? err.message
              : `Attempt ${attemptsMade}/${maxAttempts} failed; retry scheduled`,
            timestamp: new Date(),
          },
        },
      }).catch(() => { });

      if (isFinalFailure) {
        complaintEventBus.emitComplaintEvent("complaint.processing_failed", {
          complaintId: job.data.complaintId,
          mongoId: job.data.mongoId,
          reason: err.message,
          timestamp: new Date().toISOString(),
        });
      }
    }
  });

  return worker;
}

export async function recoverUnprocessedComplaints(
  staleMs = STALE_PROCESSING_MS
): Promise<{ reenqueuedOutbox: number; recoveredStale: number }> {
  const staleCutoff = new Date(Date.now() - staleMs);

  // 1. Outbox recovery: queued complaints that failed to enqueue to Redis
  const unqueued = await Complaint.find({
    processingStatus: "queued",
    enqueuedAt: null,
  })
    .select("_id complaintId")
    .limit(50)
    .lean();

  let reenqueuedOutbox = 0;
  for (const c of unqueued) {
    await enqueueComplaintProcessing(
      {
        complaintId: c.complaintId,
        mongoId: c._id.toString(),
      },
      { forceRequeue: true }
    );
    await Complaint.findByIdAndUpdate(c._id, { enqueuedAt: new Date() });
    reenqueuedOutbox++;
  }

  // 2. Stale processing recovery: worker crashed mid-processing
  const stale = await Complaint.find({
    processingStatus: "processing",
    processingStartedAt: { $lt: staleCutoff },
  })
    .select("_id complaintId")
    .limit(50)
    .lean();

  let recoveredStale = 0;
  for (const c of stale) {
    const claimed = await Complaint.findOneAndUpdate(
      {
        _id: c._id,
        processingStatus: "processing",
        processingStartedAt: { $lt: staleCutoff },
      },
      {
        $set: {
          processingStatus: "queued",
          processingStartedAt: null,
        },
        $push: {
          processingHistory: {
            step: "stale_recovery",
            status: "skipped",
            message: "Reset stale processing job after worker timeout/crash",
            timestamp: new Date(),
          },
        },
      },
      { returnDocument: "after" }
    );
    if (!claimed) continue;

    await enqueueComplaintProcessing(
      {
        complaintId: c.complaintId,
        mongoId: c._id.toString(),
      },
      { forceRequeue: true }
    );
    recoveredStale++;
  }

  return { reenqueuedOutbox, recoveredStale };
}

let recoveryTimer: NodeJS.Timeout | null = null;
let isRecoveryRunning = false;

export function startRecoveryScheduler(intervalMs = 60_000): void {
  if (recoveryTimer) return;

  recoveryTimer = setInterval(async () => {
    if (isRecoveryRunning) return;
    isRecoveryRunning = true;
    try {
      const res = await recoverUnprocessedComplaints();
      if (res.reenqueuedOutbox > 0 || res.recoveredStale > 0) {
        console.log("[RecoveryScheduler]", res);
      }
    } catch (err) {
      console.error(
        "[RecoveryScheduler] Error:",
        err instanceof Error ? err.message : err
      );
    } finally {
      isRecoveryRunning = false;
    }
  }, intervalMs);

  recoveryTimer.unref();
}

export function isRecoverySchedulerRunning(): boolean {
  return recoveryTimer !== null;
}

export function stopRecoveryScheduler(): void {
  if (recoveryTimer) {
    clearInterval(recoveryTimer);
    recoveryTimer = null;
  }
}

export async function stopComplaintWorker(
  worker?: Worker<ProcessComplaintJobData> | null
): Promise<void> {
  const target = worker ?? activeWorker;
  if (target) {
    if (target === activeWorker) {
      activeWorker = null;
    }
    try {
      await target.close();
    } catch (err) {
      console.error(
        `[Worker:${PROCESS_NEW_COMPLAINT_QUEUE}] Error closing worker:`,
        err instanceof Error ? err.message : err
      );
    }
  }
  await closeRedisConnections();
}
