import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as commissionGet } from "@/app/api/v1/commission/route";
import { GET as validateGet } from "@/app/api/v1/validate/route";
import { GET, POST } from "@/app/api/manager-approvals/route";
import { createSessionToken, SESSION_COOKIE } from "@/lib/auth/session";
import { sha256 } from "@/lib/api-key-auth";
import { managerApprovalForJob, managerApprovalKey } from "@/lib/manager-approval";
import { creditCardFlagKey } from "@/lib/credit-card-flag";
import {
  readManagerApprovals,
  resetManagerApprovalsForTests,
  writeManagerApproval,
} from "@/lib/manager-approvals";
import { priceSnapshotJob } from "@/lib/snapshot-price";
import type { CommissionSnapshot, SnapshotJob } from "@/lib/types";
import { applyManagerApprovals, jobMatchesApproval } from "../../scripts/manager-approvals.mjs";

const KEY = "manager-approval-test-key-0123456789";
const HASH = sha256(KEY).toString("hex");
const ORIGINAL_HASHES = process.env.COMMISSION_API_KEY_HASHES;
const ORIGINAL_BOT = process.env.BOT_API_KEYS;
const ORIGINAL_SECRET = process.env.AUTH_SECRET;

const snapshot = JSON.parse(
  readFileSync(path.join(process.cwd(), "src/data/snapshot.json"), "utf8"),
) as CommissionSnapshot;

const approvalsFile = JSON.parse(
  readFileSync(path.join(process.cwd(), "data/source/manager-approvals.json"), "utf8"),
) as {
  approvals: Array<{ quoteNumber: string; approver: string; approvedOn: string; salesperson: string }>;
};

function job(zoho: string): SnapshotJob {
  const found = snapshot.jobs.filter((entry) => entry.zoho === zoho);
  if (found.length !== 1) throw new Error(`${zoho} matched ${found.length} jobs`);
  return found[0];
}

function cookie(username: string): string {
  const token = createSessionToken(username);
  if (!token) throw new Error("session");
  return `${SESSION_COOKIE}=${token}`;
}

beforeEach(() => {
  process.env.AUTH_SECRET = "test-secret-value-123456";
  process.env.COMMISSION_API_KEY_HASHES = `sarah-bot:${HASH}`;
  process.env.BOT_API_KEYS = JSON.stringify({ "sarah-bot": "sarah-bot-test-key-0123456789abcdef" });
  resetManagerApprovalsForTests();
});

afterEach(() => {
  process.env.AUTH_SECRET = ORIGINAL_SECRET;
  if (ORIGINAL_HASHES == null) delete process.env.COMMISSION_API_KEY_HASHES;
  else process.env.COMMISSION_API_KEY_HASHES = ORIGINAL_HASHES;
  if (ORIGINAL_BOT == null) delete process.env.BOT_API_KEYS;
  else process.env.BOT_API_KEYS = ORIGINAL_BOT;
  resetManagerApprovalsForTests();
});

describe("manager approval file", () => {
  it("matches a base quote and refuses to guess between QT and CO", () => {
    const qt = { zoho: "WT-03684", estimateNumber: "WT-03684-QT01", jobNumber: "WT-03684-QT01", id: "qt" };
    const co = { zoho: "WT-03684", estimateNumber: "WT-03684-CO01", jobNumber: "WT-03684-CO01", id: "co" };
    expect(jobMatchesApproval(qt, "WT-03684-QT01")).toBe(true);
    expect(jobMatchesApproval(co, "WT-03684-QT01")).toBe(false);
    expect(() =>
      applyManagerApprovals([qt, co], {
        approvals: [{ quoteNumber: "WT-03684", approver: "Mike", approvedOn: "2026-12-18" }],
      }),
    ).toThrow(/matches 2 jobs/);
    const onlyQt = applyManagerApprovals([qt, co], {
      approvals: [
        {
          quoteNumber: "WT-03684-QT01",
          approver: "Mike",
          approvedOn: "2026-12-18",
          salesperson: "",
        },
      ],
    });
    expect(
      onlyQt
        .filter((entry: { managerApproved?: boolean }) => entry.managerApproved)
        .map((entry: { id: string }) => entry.id),
    ).toEqual(["qt"]);
  });

  it("refuses a quote that is not in the snapshot or a salesperson that does not match", () => {
    const one = {
      zoho: "WT-01000",
      estimateNumber: "WT-01000-QT01",
      jobNumber: "WT-01000-QT01",
      id: "one",
      salesperson: "Dana Hojnacki",
    };
    expect(() =>
      applyManagerApprovals([one], {
        approvals: [{ quoteNumber: "WT-01999", approver: "Mike", approvedOn: "2026-12-18" }],
      }),
    ).toThrow(/matches no snapshot job/);
    expect(() =>
      applyManagerApprovals([one], {
        approvals: [
          {
            quoteNumber: "WT-01000",
            approver: "Mike",
            approvedOn: "2026-12-18",
            salesperson: "Amy Haley",
          },
        ],
      }),
    ).toThrow(/listed for Amy Haley/);
  });

  it("stamps the four written approvals onto exactly one job each", () => {
    const cleared = snapshot.jobs.map((entry) => ({
      ...entry,
      managerApproved: false,
      managerApprover: null,
      managerApprovedOn: null,
    }));
    const stamped = applyManagerApprovals(cleared, approvalsFile);
    const approved = stamped.filter((entry: { managerApproved?: boolean }) => entry.managerApproved);
    expect(approved.map((entry: { zoho: string }) => entry.zoho).sort()).toEqual([
      "WT-02810",
      "WT-03625",
      "WT-03666",
      "WT-03695",
    ]);
    for (const entry of approved) {
      expect(entry.managerApprover).toBe("Mike");
      expect(entry.managerApprovedOn).toBe("2026-12-18");
    }
    for (const row of approvalsFile.approvals) {
      const matches = snapshot.jobs.filter((entry) => entry.zoho === row.quoteNumber);
      expect(matches).toHaveLength(1);
      expect(matches[0].salesperson).toBe(row.salesperson);
      expect(matches[0].managerApproved).toBe(true);
      expect(matches[0].managerApprover).toBe("Mike");
    }
  });
});

describe("approved special-pricing jobs", () => {
  const cases = [
    {
      zoho: "WT-03666",
      rep: "Dana Hojnacki",
      rate: 0.07,
      list: 2527.74,
      charged: 1770.23,
      percentUnder: 29.97,
      before: 0,
      after: 123.92,
      listVerified: true,
    },
    {
      zoho: "WT-02810",
      rep: "Dana Hojnacki",
      rate: 0.07,
      list: 122.73,
      charged: 72.12,
      percentUnder: 41.24,
      before: 0,
      after: 5.05,
      listVerified: true,
    },
    {
      zoho: "WT-03695",
      rep: "Amy Haley",
      rate: 0.05,
      list: 1103.66,
      charged: 702.86,
      percentUnder: 36.32,
      before: 0,
      after: 35.14,
      listVerified: true,
    },
    {
      zoho: "WT-03625",
      rep: "Blake Parish",
      rate: 0.15,
      list: null,
      charged: 13315.4,
      percentUnder: null,
      before: 1997.31,
      after: 1997.31,
      listVerified: false,
    },
  ] as const;

  it("pays rate times the commissionable amount, and keeps the unapproved amount when approval is off", () => {
    for (const row of cases) {
      const entry = job(row.zoho);
      expect(entry.salesperson).toBe(row.rep);
      expect(entry.managerApprover).toBe("Mike");
      const blocked = priceSnapshotJob(entry, { managerApproved: false });
      const approved = priceSnapshotJob(entry);
      expect(blocked.commission).toBe(row.before);
      expect(approved.commission).toBe(row.after);
      expect(approved.rate).toBe(row.rate);
      expect(approved.charged).toBe(row.charged);
      expect(approved.listPrice).toBe(row.list);
      expect(approved.listVerified).toBe(row.listVerified);
      expect(approved.managerApproved).toBe(true);
      expect(approved.managerApprover).toBe("Mike");
      if (row.list != null) {
        expect(approved.status).toBe("manager_approved");
        expect(approved.belowFloor).toBe(true);
        const percent = Math.round(((row.list - row.charged) / row.list) * 10000) / 100;
        expect(percent).toBe(row.percentUnder);
      } else {
        expect(approved.status).toBe("list_not_verified");
        expect(approved.needsReview).toBe(true);
      }
    }
  });

  it("shows the approval on validate and the commission lookup, and an unapprove overrides the snapshot", async () => {
    const headers = new Headers({ authorization: `Bearer ${KEY}` });
    const validated = await validateGet(
      new Request("http://localhost/api/v1/validate?quote=WT-03666&rep=Dana&commission=123.92", {
        headers,
      }),
    );
    expect(validated.status).toBe(200);
    const body = (await validated.json()) as {
      status: string;
      expectedCommission: number;
      tier: string;
      managerApproved: boolean;
      managerApprover: string | null;
      flags: string[];
      reasons: string[];
    };
    expect(body.status).toBe("valid");
    expect(body.expectedCommission).toBe(123.92);
    expect(body.tier).toBe("manager approved");
    expect(body.managerApproved).toBe(true);
    expect(body.managerApprover).toBe("Mike");
    expect(body.flags).toContain("manager approved");
    expect(body.flags).not.toContain("below 10% floor");
    expect(body.flags).not.toContain("approval needed");
    expect(body.reasons.join(" ")).toContain("Manager approved by Mike");

    const lookup = await commissionGet(
      new Request("http://localhost/api/v1/commission?estimate=WT-03666", {
        headers: new Headers({ authorization: "Bearer sarah-bot-test-key-0123456789abcdef" }),
      }),
    );
    expect(lookup.status).toBe(200);
    const record = (await lookup.json()) as {
      commission: number;
      policy: string;
      managerApproved: boolean;
      managerApprover: string | null;
    };
    expect(record.commission).toBe(123.92);
    expect(record.policy).toBe("manager approved");
    expect(record.managerApproved).toBe(true);
    expect(record.managerApprover).toBe("Mike");

    const target = job("WT-03666");
    const saved = await writeManagerApproval({
      key: managerApprovalKey(target),
      approved: false,
      approver: "Mike",
      updatedBy: "admin",
      updatedAt: "2026-12-18T00:00:00.000Z",
      estimateNumber: target.estimateNumber,
      jobNumber: target.jobNumber,
      quoteNumber: target.zoho,
      jobId: target.id,
    });
    expect(saved).toBe(true);
    expect(managerApprovalKey(target)).toBe(creditCardFlagKey(target));
    const stored = await readManagerApprovals();
    expect(managerApprovalForJob(target, stored).approved).toBe(false);

    const cleared = await commissionGet(
      new Request("http://localhost/api/v1/commission?estimate=WT-03666", {
        headers: new Headers({ authorization: "Bearer sarah-bot-test-key-0123456789abcdef" }),
      }),
    );
    const clearedBody = (await cleared.json()) as { commission: number; policy: string; managerApproved: boolean };
    expect(clearedBody.commission).toBe(0);
    expect(clearedBody.managerApproved).toBe(false);
    expect(clearedBody.policy).toBe("undersold >=10% needs manager approval");
  });
});

describe("manager approval route", () => {
  it("lets an admin save an approval and rejects everyone else", async () => {
    const target = job("WT-03625");
    const anonymous = await GET(new Request("http://localhost/api/manager-approvals"));
    expect(anonymous.status).toBe(401);

    const stranger = await POST(
      new Request("http://localhost/api/manager-approvals", {
        method: "POST",
        headers: { cookie: cookie("Jenny"), "content-type": "application/json" },
        body: JSON.stringify({ jobId: target.id, approved: false }),
      }),
    );
    expect(stranger.status).toBe(403);

    const saved = await POST(
      new Request("http://localhost/api/manager-approvals", {
        method: "POST",
        headers: { cookie: cookie("Kelly"), "content-type": "application/json" },
        body: JSON.stringify({ jobId: target.id, approved: true }),
      }),
    );
    expect(saved.status).toBe(200);
    const body = (await saved.json()) as {
      key: string;
      approval: { approved: boolean; approver: string; updatedBy: string };
    };
    expect(body.key).toBe(managerApprovalKey(target));
    expect(body.approval.approved).toBe(true);
    expect(body.approval.approver).toBe("Mike");
    expect(body.approval.updatedBy).toBe("Kelly");

    const listed = await GET(
      new Request("http://localhost/api/manager-approvals", { headers: { cookie: cookie("Sarah") } }),
    );
    expect(listed.status).toBe(200);
    const list = (await listed.json()) as { approvals: Record<string, { approved: boolean }> };
    expect(list.approvals[body.key].approved).toBe(true);

    const missing = await POST(
      new Request("http://localhost/api/manager-approvals", {
        method: "POST",
        headers: { cookie: cookie("admin"), "content-type": "application/json" },
        body: JSON.stringify({ jobId: "not-a-job", approved: true }),
      }),
    );
    expect(missing.status).toBe(404);
  });
});
