import test from "node:test";
import assert from "node:assert/strict";
import { authorize, AuthenticatedRequest } from "../middleware/auth.js";
import { createWard } from "../controllers/adminController.js";
import { getPublicComplaints } from "../controllers/publicController.js";
import { Complaint } from "../models/Complaint.js";

test("1. authorize('admin') rejects citizen and officer with 403", () => {
  const middleware = authorize("admin");
  for (const role of ["citizen", "officer"] as const) {
    let capturedErr: { statusCode?: number } | undefined;
    middleware(
      { user: { id: "u1", role } } as unknown as AuthenticatedRequest,
      {} as never,
      (err) => {
        capturedErr = err as { statusCode?: number };
      }
    );
    assert.equal(capturedErr?.statusCode, 403);
  }
});

test("2. createWard rejects invalid GeoJSON geometry with 400", async () => {
  let capturedErr: { statusCode?: number } | undefined;
  await createWard(
    {
      body: {
        name: "Invalid Ward",
        code: "INV-1",
        boundary: { type: "Polygon", coordinates: [[[0, 0], [1, 1]]] },
      },
    } as never,
    {} as never,
    (err) => {
      capturedErr = err as { statusCode?: number };
    }
  );
  assert.equal(capturedErr?.statusCode, 400);
});

test("3. getPublicComplaints projects only anonymized public fields", async () => {
  const origFind = Complaint.find;
  let selectedFields = "";
  try {
    (Complaint.find as unknown) = () => ({
      select(fields: string) {
        selectedFields = fields;
        return {
          sort: () => ({
            limit: () => ({
              lean: async () => [],
            }),
          }),
        };
      },
    });

    const res = {
      status() {
        return { json() {} };
      },
    };
    await getPublicComplaints({ query: {} } as never, res as never, () => {});
    assert.equal(
      selectedFields,
      "complaintId category status priority location createdAt resolvedAt"
    );
    assert.equal(selectedFields.includes("citizenId"), false);
    assert.equal(selectedFields.includes("description"), false);
  } finally {
    Complaint.find = origFind;
  }
});
