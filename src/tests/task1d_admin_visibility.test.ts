import assert from "node:assert/strict";
import test from "node:test";
import mongoose from "mongoose";
import {
  listAdminComplaints,
  listWards,
} from "../controllers/adminController.js";
import { getManualReviewComplaints } from "../controllers/complaintController.js";
import { AuthenticatedRequest, authorize } from "../middleware/auth.js";
import { Complaint } from "../models/Complaint.js";
import { User } from "../models/User.js";
import { Ward } from "../models/Ward.js";

interface StoredComplaintRecord {
  _id: mongoose.Types.ObjectId;
  complaintId: string;
  citizenId: mongoose.Types.ObjectId;
  category: string;
  description: string;
  beforeImage: string;
  beforeImagePublicId: string;
  location: { type: "Point"; coordinates: [number, number] };
  wardId: mongoose.Types.ObjectId | null;
  assignedOfficer: mongoose.Types.ObjectId | null;
  assignmentStatus: "unassigned" | "assigned" | "manual_review";
  requiresManualAssignment: boolean;
  processingStatus: "queued" | "processing" | "completed" | "failed";
  status: "pending" | "in_progress" | "resolved";
  priority: "low" | "medium" | "high" | "critical";
  isDemoWardFallback: boolean;
  isDemoZone: boolean;
  createdAt: Date;
}

function makeMockRes<T>() {
  let statusCode = 0;
  let body: T | undefined;
  return {
    res: {
      status(code: number) {
        statusCode = code;
        return {
          json(payload: T) {
            body = payload;
          },
        };
      },
    } as never,
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

function matchesFilter(
  doc: StoredComplaintRecord,
  filter: Record<string, unknown>
): boolean {
  for (const [key, val] of Object.entries(filter)) {
    if (key === "$or" && Array.isArray(val)) {
      const ok = val.some((sub) =>
        matchesFilter(doc, sub as Record<string, unknown>)
      );
      if (!ok) return false;
      continue;
    }
    const docVal = (doc as unknown as Record<string, unknown>)[key];
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const op = val as Record<string, unknown>;
      if ("$ne" in op && docVal === op.$ne) return false;
      if ("$in" in op && Array.isArray(op.$in) && !op.$in.includes(docVal)) {
        return false;
      }
      if ("$regex" in op && typeof op.$regex === "string") {
        const re = new RegExp(
          op.$regex,
          typeof op.$options === "string" ? op.$options : ""
        );
        if (!re.test(String(docVal ?? ""))) return false;
      }
      continue;
    }
    if (docVal !== val) return false;
  }
  return true;
}

function patchComplaintStore(records: StoredComplaintRecord[]) {
  const origFind = Complaint.find;
  const origCount = Complaint.countDocuments;
  const origAgg = Complaint.aggregate;
  const origWardFind = Ward.find;
  const origUserFind = User.find;
  let capturedSort: Record<string, number> | null = null;

  (Complaint.find as unknown) = (filter: Record<string, unknown> = {}) => {
    let sortSpec: Record<string, number> = { createdAt: -1, _id: -1 };
    let skipN = 0;
    let limitN = records.length;
    const chain = {
      sort(spec: Record<string, number>) {
        sortSpec = spec;
        capturedSort = spec;
        return chain;
      },
      skip(n: number) {
        skipN = n;
        return chain;
      },
      limit(n: number) {
        limitN = n;
        return chain;
      },
      select() {
        return chain;
      },
      lean: async () => {
        const filtered = records.filter((r) => matchesFilter(r, filter));
        filtered.sort((a, b) => {
          const dt = b.createdAt.getTime() - a.createdAt.getTime();
          if (dt !== 0) return dt;
          if ("_id" in sortSpec) {
            return b._id.toString().localeCompare(a._id.toString());
          }
          return 0;
        });
        return filtered.slice(skipN, skipN + limitN).map((r) => ({ ...r }));
      },
    };
    return chain;
  };

  (Complaint.countDocuments as unknown) = async (
    filter: Record<string, unknown> = {}
  ) => records.filter((r) => matchesFilter(r, filter)).length;

  (Complaint.aggregate as unknown) = async (
    pipeline: Array<{ $group?: { _id: string } }>
  ) => {
    const field = pipeline[0]?.$group?._id?.replace("$", "");
    if (!field) return [];
    const counts = new Map<string, number>();
    for (const r of records) {
      const v = String((r as unknown as Record<string, unknown>)[field] ?? "");
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    return Array.from(counts.entries()).map(([k, count]) => ({ _id: k, count }));
  };

  (Ward.find as unknown) = () => ({
    select: () => ({
      lean: async () => [
        {
          _id: records[2]?.wardId,
          name: "Fateh Sagar Ward",
          code: "WRD-FS",
          isDemo: false,
        },
      ],
    }),
  });

  (User.find as unknown) = () => ({
    select: () => ({
      lean: async () => [
        {
          _id: records[2]?.assignedOfficer,
          name: "Officer Asha",
          email: "asha@jheelrakshak.in",
        },
      ],
    }),
  });

  return {
    getCapturedSort: () => capturedSort,
    restore() {
      Complaint.find = origFind;
      Complaint.countDocuments = origCount;
      Complaint.aggregate = origAgg;
      Ward.find = origWardFind;
      User.find = origUserFind;
    },
  };
}

test("1. Admin complaints list returns queued, manual_review, failed, and assigned complaints without hiding queued records", async () => {
  const sameTime = new Date("2026-12-26T17:57:24.066Z");
  const wardId = new mongoose.Types.ObjectId();
  const officerId = new mongoose.Types.ObjectId();
  const citizenId = new mongoose.Types.ObjectId();

  const records: StoredComplaintRecord[] = [
    {
      _id: new mongoose.Types.ObjectId("6b30000411dcc89a22bf0c11"),
      complaintId: "JR-20261226-QUEUED01",
      citizenId,
      category: "Garbage Dumping",
      description: "Freshly submitted while worker was asleep",
      beforeImage: "https://res.cloudinary.com/demo/image/upload/before1.jpg",
      beforeImagePublicId: "pub-1",
      location: { type: "Point", coordinates: [73.681, 24.599] },
      wardId: null,
      assignedOfficer: null,
      assignmentStatus: "unassigned",
      requiresManualAssignment: false,
      processingStatus: "queued",
      status: "pending",
      priority: "medium",
      isDemoWardFallback: false,
      isDemoZone: false,
      createdAt: sameTime,
    },
    {
      _id: new mongoose.Types.ObjectId("6b30000411dcc89a22bf0c12"),
      complaintId: "JR-20261226-MANUAL01",
      citizenId,
      category: "Sewage Overflow",
      description: "Outside polygons",
      beforeImage: "https://res.cloudinary.com/demo/image/upload/before2.jpg",
      beforeImagePublicId: "pub-2",
      location: { type: "Point", coordinates: [75.832, 26.904] },
      wardId: null,
      assignedOfficer: null,
      assignmentStatus: "manual_review",
      requiresManualAssignment: true,
      processingStatus: "completed",
      status: "pending",
      priority: "high",
      isDemoWardFallback: false,
      isDemoZone: false,
      createdAt: sameTime,
    },
    {
      _id: new mongoose.Types.ObjectId("6b30000411dcc89a22bf0c13"),
      complaintId: "JR-20261226-ASSIGN01",
      citizenId,
      category: "Plastic Waste",
      description: "Assigned to ward",
      beforeImage: "https://res.cloudinary.com/demo/image/upload/before3.jpg",
      beforeImagePublicId: "pub-3",
      location: { type: "Point", coordinates: [73.675, 24.6] },
      wardId,
      assignedOfficer: officerId,
      assignmentStatus: "assigned",
      requiresManualAssignment: false,
      processingStatus: "completed",
      status: "in_progress",
      priority: "low",
      isDemoWardFallback: false,
      isDemoZone: false,
      createdAt: new Date("2026-12-26T16:00:00.000Z"),
    },
    {
      _id: new mongoose.Types.ObjectId("6b30000411dcc89a22bf0c14"),
      complaintId: "JR-20261226-FAILED01",
      citizenId,
      category: "Illegal Construction",
      description: "Worker execution failed",
      beforeImage: "https://res.cloudinary.com/demo/image/upload/before4.jpg",
      beforeImagePublicId: "pub-4",
      location: { type: "Point", coordinates: [73.68, 24.59] },
      wardId: null,
      assignedOfficer: null,
      assignmentStatus: "unassigned",
      requiresManualAssignment: false,
      processingStatus: "failed",
      status: "pending",
      priority: "high",
      isDemoWardFallback: false,
      isDemoZone: false,
      createdAt: new Date("2026-12-26T15:00:00.000Z"),
    },
  ];

  const store = patchComplaintStore(records);
  try {
    // 1. All 4 persisted complaints visible in Admin list
    const allMock = makeMockRes<{
      success: boolean;
      data: {
        complaints: Array<{
          complaintId: string;
          processingStatus: string;
          wardName?: string;
        }>;
        pagination: { page: number; limit: number; total: number; totalPages: number };
        summary: {
          total: number;
          queued: number;
          failed: number;
          manualReview: number;
          unassigned: number;
          assigned: number;
        };
      };
    }>();
    await listAdminComplaints({ query: {} } as never, allMock.res, (e) => {
      throw e;
    });
    assert.equal(allMock.getStatus(), 200);
    assert.deepEqual(store.getCapturedSort(), { createdAt: -1, _id: -1 });
    assert.equal(allMock.getBody()?.data.complaints.length, 4);
    assert.equal(allMock.getBody()?.data.summary.total, 4);
    assert.equal(allMock.getBody()?.data.summary.queued, 1);
    assert.equal(allMock.getBody()?.data.summary.failed, 1);
    assert.equal(allMock.getBody()?.data.summary.manualReview, 1);
    assert.equal(allMock.getBody()?.data.summary.assigned, 1);

    // Assigned complaint carries wardName when enriched or stays discoverable
    const assigned = allMock
      .getBody()
      ?.data.complaints.find((c) => c.complaintId === "JR-20261226-ASSIGN01");
    assert.ok(assigned);

    // 2. Pagination with tie-broken sort yields zero duplicates and covers all 4 items
    const p1 = makeMockRes<{
      data: { complaints: Array<{ complaintId: string }>; pagination: { totalPages: number } };
    }>();
    const p2 = makeMockRes<{
      data: { complaints: Array<{ complaintId: string }>; pagination: { totalPages: number } };
    }>();
    await listAdminComplaints(
      { query: { page: "1", limit: "2" } } as never,
      p1.res,
      (e) => {
        throw e;
      }
    );
    await listAdminComplaints(
      { query: { page: "2", limit: "2" } } as never,
      p2.res,
      (e) => {
        throw e;
      }
    );
    const ids = [
      ...(p1.getBody()?.data.complaints.map((c) => c.complaintId) ?? []),
      ...(p2.getBody()?.data.complaints.map((c) => c.complaintId) ?? []),
    ];
    assert.equal(p1.getBody()?.data.pagination.totalPages, 2);
    assert.equal(ids.length, 4);
    assert.equal(new Set(ids).size, 4);

    // 3. Filtering by processingStatus=queued returns only queued complaint
    const qMock = makeMockRes<{
      data: { complaints: Array<{ complaintId: string; processingStatus: string }> };
    }>();
    await listAdminComplaints(
      { query: { processingStatus: "queued" } } as never,
      qMock.res,
      (e) => {
        throw e;
      }
    );
    assert.equal(qMock.getBody()?.data.complaints.length, 1);
    assert.equal(
      qMock.getBody()?.data.complaints[0]?.complaintId,
      "JR-20261226-QUEUED01"
    );

    // 4. Manual review keeps exact subset AND exposes awaiting/failed processing counts
    const mrMock = makeMockRes<{
      data: {
        complaints: Array<{ complaintId: string }>;
        meta: { awaitingProcessingCount: number; failedProcessingCount: number };
      };
    }>();
    await getManualReviewComplaints(
      { user: { id: citizenId.toString(), role: "admin" } } as AuthenticatedRequest,
      mrMock.res,
      (e) => {
        throw e;
      }
    );
    assert.equal(mrMock.getStatus(), 200);
    assert.deepEqual(
      mrMock.getBody()?.data.complaints.map((c) => c.complaintId),
      ["JR-20261226-MANUAL01"]
    );
    assert.equal(mrMock.getBody()?.data.meta.awaitingProcessingCount, 1);
    assert.equal(mrMock.getBody()?.data.meta.failedProcessingCount, 1);
  } finally {
    store.restore();
  }
});

test("2. Admin listWards returns explicit diagnostic meta for empty and populated ward DB and surfaces errors", async () => {
  const origFind = Ward.find;
  try {
    // Empty DB -> explicit isEmpty: true, databaseChecked: true
    (Ward.find as unknown) = () => ({
      populate: () => ({
        sort: () => ({
          lean: async () => [],
        }),
      }),
    });
    const emptyMock = makeMockRes<{
      success: boolean;
      data: {
        wards: unknown[];
        meta: {
          total: number;
          activeCount: number;
          inactiveCount: number;
          isEmpty: boolean;
          databaseChecked: boolean;
        };
      };
    }>();
    await listWards({} as never, emptyMock.res, (e) => {
      throw e;
    });
    assert.equal(emptyMock.getStatus(), 200);
    assert.equal(emptyMock.getBody()?.data.wards.length, 0);
    assert.deepEqual(emptyMock.getBody()?.data.meta, {
      total: 0,
      activeCount: 0,
      inactiveCount: 0,
      isEmpty: true,
      databaseChecked: true,
    });

    // Populated DB -> returns active & inactive wards cleanly with accurate counts
    (Ward.find as unknown) = () => ({
      populate: () => ({
        sort: () => ({
          lean: async () => [
            { _id: new mongoose.Types.ObjectId(), name: "Ward A", code: "WA", isActive: true, isDemo: false },
            { _id: new mongoose.Types.ObjectId(), name: "Ward B", code: "WB", isActive: false, isDemo: false },
          ],
        }),
      }),
    });
    const popMock = makeMockRes<{
      data: {
        wards: Array<{ code: string }>;
        meta: { total: number; activeCount: number; inactiveCount: number; isEmpty: boolean };
      };
    }>();
    await listWards({} as never, popMock.res, (e) => {
      throw e;
    });
    assert.equal(popMock.getBody()?.data.wards.length, 2);
    assert.equal(popMock.getBody()?.data.meta.activeCount, 1);
    assert.equal(popMock.getBody()?.data.meta.inactiveCount, 1);
    assert.equal(popMock.getBody()?.data.meta.isEmpty, false);

    // DB failure propagates through next(err) — never disguised as empty 200
    const dbErr = new Error("Mongo connection failed");
    (Ward.find as unknown) = () => ({
      populate: () => ({
        sort: () => ({
          lean: async () => {
            throw dbErr;
          },
        }),
      }),
    });
    let caught: unknown;
    await listWards({} as never, makeMockRes().res, (e) => {
      caught = e;
    });
    assert.equal(caught, dbErr);
  } finally {
    Ward.find = origFind;
  }
});

test("3. Admin authorization blocks citizen and officer access", () => {
  const mw = authorize("admin");
  for (const role of ["citizen", "officer"] as const) {
    let err: { statusCode?: number } | undefined;
    mw({ user: { id: "u1", role } } as AuthenticatedRequest, {} as never, (e) => {
      err = e as { statusCode?: number };
    });
    assert.equal(err?.statusCode, 403);
  }
});
