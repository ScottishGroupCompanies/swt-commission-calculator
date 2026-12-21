import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as healthGet } from "@/app/api/v1/health/route";
import { GET as jobGet, POST as jobPost } from "@/app/api/v1/jobs/[quoteNumber]/route";
import { GET as jobsGet } from "@/app/api/v1/jobs/route";
import { GET as summaryGet } from "@/app/api/v1/reps/[rep]/summary/route";
import { GET as validateGet, POST as validatePost } from "@/app/api/v1/validate/route";
import { identifyApiKey, parseApiKeyHashes, sha256 } from "@/lib/api-key-auth";
import { findRep, roundMoney } from "@/lib/commission";
import { policyForJob } from "@/lib/commission-lookup";
import { creditCardFlagKey } from "@/lib/credit-card-flag";
import { resetCreditCardFlagsForTests, writeCreditCardFlag } from "@/lib/credit-card-flags";
import { resetManagerApprovalsForTests } from "@/lib/manager-approvals";
import { booksFreshnessIso } from "@/lib/freshness";
import { normalizeQuoteNumber } from "@/lib/quotes";
import { findCommissionRep, JOB_LIST_LIMIT, repsEquivalent } from "@/lib/read-api";
import { rateLimits, resetRateLimits } from "@/lib/rate-limit";
import { priceSnapshotJob } from "@/lib/snapshot-price";
import type { CommissionSnapshot, SnapshotJob } from "@/lib/types";
import { proxy } from "@/proxy";
import { NextRequest } from "next/server";

const KEY = "read-api-test-key-0123456789abcdef";
const OTHER = "read-api-other-key-fedcba9876543210";
const BAD_KEY = "not-a-real-commission-api-key-zzzz";
const HASH = sha256(KEY).toString("hex");
const OTHER_HASH = sha256(OTHER).toString("hex");

const ORIGINAL = process.env.COMMISSION_API_KEY_HASHES;

const snapshot = JSON.parse(
  readFileSync(path.join(process.cwd(), "src/data/snapshot.json"), "utf8"),
) as CommissionSnapshot;

const INITIALS: Record<string, string> = {
  dana: "DH",
  amy: "AH",
  blake: "BP",
  scott: "SG",
  john: "J",
};

function auth(key: string, extra?: Record<string, string>): Headers {
  const headers = new Headers(extra);
  headers.set("authorization", `Bearer ${key}`);
  return headers;
}

function quoteKey(job: SnapshotJob): string {
  return normalizeQuoteNumber(job.zoho || job.estimateNumber);
}

function uniqueQuotes(jobs: SnapshotJob[]): Set<string> {
  const counts = new Map<string, number>();
  for (const job of jobs) {
    const key = quoteKey(job);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return new Set([...counts.entries()].filter(([, count]) => count === 1).map(([key]) => key));
}

const oneQuote = uniqueQuotes(snapshot.jobs);

function describeJob(job: SnapshotJob) {
  const price = priceSnapshotJob(job);
  return { job, price, branch: policyForJob(job, price) };
}

const described = snapshot.jobs.map(describeJob);

function cleanPayable(overThreshold: boolean) {
  return described.find((entry) => {
    const amount = entry.price.charged ?? 0;
    const rep = findRep(entry.job.salesperson);
    return (
      oneQuote.has(quoteKey(entry.job)) &&
      entry.branch.policy === "at/over list" &&
      entry.branch.commissionable &&
      entry.price.commission != null &&
      entry.price.commission > 0 &&
      entry.price.listVerified &&
      !entry.price.needsReview &&
      !entry.price.belowFloor &&
      !entry.price.notSold &&
      entry.job.commissionableAmountVerified !== false &&
      entry.job.lineItemsAvailable !== false &&
      rep != null &&
      (overThreshold ? amount > 10_000 : amount <= 10_000)
    );
  });
}

beforeEach(() => {
  process.env.COMMISSION_API_KEY_HASHES = `sarah-bot:${HASH}`;
  resetRateLimits();
  resetCreditCardFlagsForTests();
  resetManagerApprovalsForTests();
  rateLimits.readPerMinute = 120;
  rateLimits.invalidPerMinute = 30;
});

afterEach(() => {
  if (ORIGINAL == null) delete process.env.COMMISSION_API_KEY_HASHES;
  else process.env.COMMISSION_API_KEY_HASHES = ORIGINAL;
  resetRateLimits();
  resetCreditCardFlagsForTests();
  resetManagerApprovalsForTests();
  vi.restoreAllMocks();
});

describe("API key hashes", () => {
  it("parses label:hash and a bare hash, and rejects a plaintext key", () => {
    expect(parseApiKeyHashes(`sarah-bot:${HASH},other:${OTHER_HASH}`)).toEqual([
      { label: "sarah-bot", hash: Buffer.from(HASH, "hex") },
      { label: "other", hash: Buffer.from(OTHER_HASH, "hex") },
    ]);
    expect(parseApiKeyHashes(HASH)[0].label).toBe("key-1");
    expect(() => parseApiKeyHashes("this-is-a-plaintext-api-key")).toThrow(/SHA-256/);
    expect(() => parseApiKeyHashes(`${HASH},${HASH}`)).toThrow(/unique/);
  });

  it("matches a key only against its hash", () => {
    const keys = parseApiKeyHashes(`sarah-bot:${HASH},other:${OTHER_HASH}`);
    expect(identifyApiKey(KEY, keys)).toBe("sarah-bot");
    expect(identifyApiKey(OTHER, keys)).toBe("other");
    expect(identifyApiKey(BAD_KEY, keys)).toBeNull();
    expect(identifyApiKey(null, keys)).toBeNull();
    expect(identifyApiKey(KEY, [])).toBeNull();
    expect(sha256(KEY).equals(Buffer.from(HASH, "hex"))).toBe(true);
    expect(sha256(KEY).equals(sha256(OTHER))).toBe(false);
  });

  it("accepts sheet initials and full names for the commission reps", () => {
    expect(findCommissionRep("Dana")?.id).toBe("dana");
    expect(findCommissionRep("Dana Hojnacki")?.id).toBe("dana");
    expect(findCommissionRep("DH")?.id).toBe("dana");
    expect(findCommissionRep("d.h.")?.id).toBe("dana");
    expect(findCommissionRep("J")?.id).toBe("john");
    expect(findCommissionRep("D")).toBeNull();
    expect(repsEquivalent("AH", "Amy Haley")).toBe(true);
    expect(repsEquivalent("Amy", "Dana Hojnacki")).toBe(false);
    expect(repsEquivalent("KF", "Katie Pelowich Faith")).toBe(true);
    expect(repsEquivalent("Dana", "Katie Pelowich Faith")).toBe(false);
  });
});

describe("read API auth", () => {
  it("returns 401 for a missing or wrong key and does not leak job data", async () => {
    const missing = await jobsGet(new Request("http://localhost/api/v1/jobs?rep=Dana"));
    expect(missing.status).toBe(401);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(await missing.json()).toEqual({ error: "Unauthorized" });

    const wrong = await validateGet(
      new Request("http://localhost/api/v1/validate?quote=WT-03656&rep=Dana&commission=33.32", {
        headers: auth(BAD_KEY),
      }),
    );
    expect(wrong.status).toBe(401);
    const wrongBody = JSON.stringify(await wrong.json());
    expect(wrongBody).toBe(JSON.stringify({ error: "Unauthorized" }));
    expect(wrongBody).not.toContain(BAD_KEY);
    expect(wrongBody).not.toContain("Mannella");
    expect(wrongBody).not.toContain("expectedCommission");

    const mismatched = await jobsGet(
      new Request("http://localhost/api/v1/jobs", {
        headers: auth(KEY, { "x-api-key": OTHER }),
      }),
    );
    expect(mismatched.status).toBe(401);
  });

  it("accepts the right key from a test hash via Bearer or x-api-key", async () => {
    const bearer = await healthAwareJobs("authorization", `Bearer ${KEY}`);
    expect(bearer.status).toBe(200);
    const header = await jobsGet(
      new Request("http://localhost/api/v1/jobs?rep=Dana&from=2026-11-01&to=2026-11-30", {
        headers: { "x-api-key": KEY },
      }),
    );
    expect(header.status).toBe(200);
    expect(header.headers.get("cache-control")).toBe("no-store");
    const body = (await header.json()) as { jobs: Array<{ rep: string; commission: number | null }> };
    expect(body.jobs.length).toBeGreaterThan(0);
    expect(body.jobs.every((job) => findRep(job.rep)?.id === "dana")).toBe(true);
  });

  it("returns 503 disabled when the hash list is missing or invalid, including for the right key", async () => {
    delete process.env.COMMISSION_API_KEY_HASHES;
    const missing = await jobsGet(
      new Request("http://localhost/api/v1/jobs?rep=Dana", { headers: auth(KEY) }),
    );
    expect(missing.status).toBe(503);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(await missing.json()).toEqual({ error: "disabled" });

    process.env.COMMISSION_API_KEY_HASHES = "not-a-hash";
    const invalid = await validateGet(
      new Request("http://localhost/api/v1/validate?quote=WT-03656", { headers: auth(KEY) }),
    );
    expect(invalid.status).toBe(503);
    expect(await invalid.json()).toEqual({ error: "disabled" });
  });

  it("serves health without a key and does not send the pages to login", async () => {
    delete process.env.COMMISSION_API_KEY_HASHES;
    const response = await healthGet();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, fetchedAt: booksFreshnessIso(snapshot) });

    for (const path of ["/api/v1/health", "/api/v1/jobs", "/api/v1/validate", "/api/v1/jobs/WT-03656"]) {
      const open = proxy(new NextRequest(`http://localhost${path}`));
      expect(open.headers.get("location")).toBeNull();
    }
  });

  it("rate limits a key and a wrong key", async () => {
    rateLimits.readPerMinute = 1;
    const first = await jobsGet(new Request("http://localhost/api/v1/jobs?rep=John", { headers: auth(KEY) }));
    expect(first.status).toBe(200);
    const second = await jobsGet(new Request("http://localhost/api/v1/jobs?rep=John", { headers: auth(KEY) }));
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBe("60");
    expect(await second.json()).toEqual({ error: "Too many requests." });

    resetRateLimits();
    rateLimits.invalidPerMinute = 1;
    const bad = await jobsGet(new Request("http://localhost/api/v1/jobs", { headers: auth(BAD_KEY) }));
    expect(bad.status).toBe(401);
    const again = await jobsGet(new Request("http://localhost/api/v1/jobs", { headers: auth(BAD_KEY) }));
    expect(again.status).toBe(429);
  });
});

async function healthAwareJobs(header: string, value: string) {
  return jobsGet(
    new Request("http://localhost/api/v1/jobs?rep=Scott", {
      headers: { [header]: value },
    }),
  );
}

describe("jobs endpoint", () => {
  it("lists a rep with the same commission the calculator shows", async () => {
    const response = await jobsGet(
      new Request("http://localhost/api/v1/jobs?rep=Dana&status=invoiced&from=2026-11-01&to=2026-11-30", {
        headers: auth(KEY),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      fetchedAt: string;
      creditCardFlagsReadable: boolean;
      matched: number;
      count: number;
      truncated: boolean;
      jobs: Array<{
        quoteNumber: string;
        jobId: string;
        rep: string;
        customer: string;
        status: string;
        acceptedDate: string;
        quoteAmount: number | null;
        listAmount: number | null;
        commissionableAmount: number | null;
        overUnder: number | null;
        tier: string;
        commission: number | null;
        flags: string[];
      }>;
    };
    expect(body.fetchedAt).toBe(booksFreshnessIso(snapshot));
    expect(body.creditCardFlagsReadable).toBe(false);
    expect(body.truncated).toBe(false);
    expect(body.count).toBe(body.matched);
    expect(body.jobs.length).toBeGreaterThan(0);
    for (const row of body.jobs) {
      const entry = snapshot.jobs.find((job) => job.id === row.jobId);
      expect(entry).toBeTruthy();
      const price = priceSnapshotJob(entry!);
      const branch = policyForJob(entry!, price);
      expect(row.rep).toBe(entry!.salesperson);
      expect(row.customer).toBe(entry!.client);
      expect(row.status).toBe("invoiced");
      expect(row.acceptedDate >= "2026-11-01" && row.acceptedDate <= "2026-11-30").toBe(true);
      expect(row.quoteAmount).toBe(entry!.quoteAmount ?? null);
      expect(row.listAmount).toBe(price.listPrice);
      expect(row.commissionableAmount).toBe(price.charged);
      expect(row.overUnder).toBe(price.difference);
      expect(row.tier).toBe(branch.policy);
      expect(row.commission).toBe(price.commission);
      expect(findRep(row.rep)?.id).toBe("dana");
    }
  });

  it("returns line breakdown for one quote and 404 when the quote is absent", async () => {
    const params = { params: Promise.resolve({ quoteNumber: "WT-03656-QT01" }) };
    const response = await jobGet(
      new Request("http://localhost/api/v1/jobs/WT-03656-QT01", { headers: auth(KEY) }),
      params,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      count: number;
      jobs: Array<{
        quoteNumber: string;
        commission: number | null;
        lines: Array<{ itemName: string; listAmount: number | null }>;
        listDetail: unknown;
        excludedLines: unknown[];
        discountLines: unknown[];
      }>;
    };
    const entry = snapshot.jobs.find((job) => job.estimateNumber === "WT-03656-QT01");
    expect(entry).toBeTruthy();
    expect(body.count).toBe(1);
    expect(body.jobs[0].quoteNumber).toBe("WT-03656");
    expect(body.jobs[0].commission).toBe(priceSnapshotJob(entry!).commission);
    expect(body.jobs[0].lines).toHaveLength(entry!.films.length);
    expect(body.jobs[0].lines[0].itemName).toBe(entry!.films[0].itemName);
    expect(body.jobs[0].listDetail).toEqual(priceSnapshotJob(entry!).listBreakdown);
    expect(body.jobs[0].excludedLines).toEqual(entry!.excludedLines ?? []);
    expect(body.jobs[0].discountLines).toEqual(entry!.discountLines ?? []);

    const missing = await jobGet(
      new Request("http://localhost/api/v1/jobs/WT-99999", { headers: auth(KEY) }),
      { params: Promise.resolve({ quoteNumber: "WT-99999" }) },
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: "No job in the commission snapshot matches that quote.",
    });
    const denied = jobPost();
    expect(denied.status).toBe(405);
  });

  it("totals a rep across the same priced jobs", async () => {
    const response = await summaryGet(
      new Request("http://localhost/api/v1/reps/DH/summary?from=2026-01-01&to=2026-12-31", {
        headers: auth(KEY),
      }),
      { params: Promise.resolve({ rep: "DH" }) },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      rep: string;
      rate: number;
      count: number;
      totals: { jobs: number; commission: number; commissionable: number };
    };
    const expected = snapshot.jobs.filter((job) => {
      if (findRep(job.salesperson)?.id !== "dana") return false;
      if (!job.acceptedDate || job.acceptedDate < "2026-01-01" || job.acceptedDate > "2026-12-31") return false;
      return true;
    });
    expect(body.rep).toBe("Dana Hojnacki");
    expect(body.rate).toBe(0.07);
    expect(body.count).toBe(expected.length);
    expect(body.totals.jobs).toBe(expected.length);
    const commission = expected.reduce((sum, job) => sum + (priceSnapshotJob(job).commission ?? 0), 0);
    expect(body.totals.commission).toBe(roundMoney(commission));
  });

  it("applies a saved credit-card flag with the 2.9% rule", async () => {
    const entry = described.find(
      (item) =>
        (item.price.charged ?? 0) > 10_000 &&
        findRep(item.job.salesperson) &&
        item.price.commission != null &&
        item.price.commission > 0,
    );
    expect(entry).toBeTruthy();
    await writeCreditCardFlag({
      key: creditCardFlagKey(entry!.job),
      paidByCreditCard: true,
      updatedBy: "Sarah",
      updatedAt: "2026-11-18T22:05:00.000Z",
      estimateNumber: entry!.job.estimateNumber,
      jobNumber: entry!.job.jobNumber,
      quoteNumber: entry!.job.zoho,
      jobId: entry!.job.id,
    });
    const response = await jobGet(
      new Request(`http://localhost/api/v1/jobs/${entry!.job.zoho}`, { headers: auth(KEY) }),
      { params: Promise.resolve({ quoteNumber: entry!.job.zoho }) },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      creditCardFlagsReadable: boolean;
      jobs: Array<{ paidByCreditCard: boolean; creditCardFee: number; commission: number | null; flags: string[] }>;
    };
    const priced = priceSnapshotJob(entry!.job, { paidByCreditCard: true });
    expect(body.creditCardFlagsReadable).toBe(false);
    expect(body.jobs[0].paidByCreditCard).toBe(true);
    expect(body.jobs[0].creditCardFee).toBe(priced.creditCardFee);
    expect(body.jobs[0].creditCardFee).toBeGreaterThan(0);
    expect(body.jobs[0].commission).toBe(priced.commission);
    expect(body.jobs[0].flags).toContain("paid by credit card");
    expect(JOB_LIST_LIMIT).toBeGreaterThan(0);
  });
});

describe("validate endpoint", () => {
  async function validate(query: string, key = KEY) {
    const response = await validateGet(
      new Request(`http://localhost/api/v1/validate?${query}`, { headers: auth(key) }),
    );
    const body = (await response.json()) as {
      quote: string;
      rep: string | null;
      status: string;
      expectedCommission: number | null;
      submittedCommission: number | null;
      difference: number | null;
      booksStatus: string | null;
      commissionable: boolean;
      list: number | null;
      tier: string | null;
      flags: string[];
      managerApproved: boolean;
      managerApprover: string | null;
      reasons: string[];
      dataFetchedAt: string;
      nextSyncHint: string;
    };
    return { response, body };
  }

  it("returns pending for an unknown quote and never 404", async () => {
    const { response, body } = await validate("quote=WT-99999-QT99&rep=Dana&commission=10");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(body.status).toBe("pending");
    expect(body.quote).toBe("WT-99999-QT99");
    expect(body.rep).toBe("Dana");
    expect(body.expectedCommission).toBeNull();
    expect(body.submittedCommission).toBe(10);
    expect(body.difference).toBeNull();
    expect(body.booksStatus).toBeNull();
    expect(body.commissionable).toBe(false);
    expect(body.list).toBeNull();
    expect(body.tier).toBeNull();
    expect(body.dataFetchedAt).toBe(booksFreshnessIso(snapshot));
    expect(body.nextSyncHint).toContain("30 minutes");
    expect(body.reasons.join(" ")).toContain("not in the calculator data yet");
  });

  it("validates a clean row within one cent, including by initials", async () => {
    const entry = cleanPayable(false);
    expect(entry).toBeTruthy();
    const rep = findRep(entry!.job.salesperson)!;
    const initials = INITIALS[rep.id];
    const expected = entry!.price.commission!;
    const open = await validate(`quote=${encodeURIComponent(entry!.job.zoho)}&rep=${encodeURIComponent(rep.name)}`);
    expect(open.body.status).toBe("valid");
    expect(open.body.expectedCommission).toBe(expected);
    expect(open.body.submittedCommission).toBeNull();
    expect(open.body.difference).toBeNull();
    expect(open.body.commissionable).toBe(true);
    expect(open.body.booksStatus).toBe(entry!.job.quoteStatus);
    expect(open.body.tier).toBe("at/over list");
    expect(open.body.list).toBe(entry!.price.listPrice);
    expect(open.body.flags).toContain("credit card flags unavailable");

    const exact = await validate(
      `quote=${encodeURIComponent(entry!.job.estimateNumber || entry!.job.zoho)}&rep=${initials}&commission=${expected}`,
    );
    expect(exact.body.status).toBe("valid");
    expect(exact.body.difference).toBe(0);
    expect(exact.body.rep).toBe(entry!.job.salesperson);

    const penny = await validate(
      `quote=${encodeURIComponent(entry!.job.zoho)}&rep=${encodeURIComponent(rep.shortName)}&commission=${expected + 0.01}`,
    );
    expect(penny.body.status).toBe("valid");
    expect(penny.body.difference).toBe(0.01);

    const off = await validate(
      `quote=${encodeURIComponent(entry!.job.zoho)}&rep=${initials}&commission=${expected + 0.02}`,
    );
    expect(off.body.status).toBe("mismatch");
    expect(off.body.difference).toBe(0.02);
    expect(off.body.reasons.join(" ")).toContain("Submitted commission does not match");

    const wrongRep = await validate(
      `quote=${encodeURIComponent(entry!.job.zoho)}&rep=Katie&commission=${expected}`,
    );
    expect(wrongRep.body.status).toBe("mismatch");
    expect(wrongRep.body.reasons.join(" ")).toContain("does not match the Books salesperson");
    expect(wrongRep.body.expectedCommission).toBe(expected);
  });

  it("marks rules that pay $0 as not commissionable and unverified rows as needs review", async () => {
    const floor = described.find(
      (entry) =>
        oneQuote.has(quoteKey(entry.job)) &&
        entry.branch.policy === "undersold >=10% needs manager approval" &&
        findRep(entry.job.salesperson),
    );
    expect(floor).toBeTruthy();
    const floorRep = findRep(floor!.job.salesperson)!;
    const floorResult = await validate(
      `quote=${encodeURIComponent(floor!.job.zoho)}&rep=${encodeURIComponent(floorRep.shortName)}&commission=50`,
    );
    expect(floorResult.body.status).toBe("not_commissionable");
    expect(floorResult.body.expectedCommission).toBe(0);
    expect(floorResult.body.commissionable).toBe(false);
    expect(floorResult.body.flags).toContain("approval needed");
    expect(floorResult.body.reasons.join(" ")).toContain("Below the 10% floor");
    expect(floorResult.body.managerApproved).toBe(false);
    expect(floorResult.body.difference).toBe(50);

    const sent = described.find((entry) => entry.job.quoteStatus === "sent" && oneQuote.has(quoteKey(entry.job)));
    expect(sent).toBeTruthy();
    const sentResult = await validate(`quote=${encodeURIComponent(sent!.job.zoho)}`);
    expect(sentResult.body.status).toBe("not_commissionable");
    expect(sentResult.body.booksStatus).toBe("sent");
    expect(sentResult.body.flags).toContain("not sold");

    const review = described.find(
      (entry) =>
        oneQuote.has(quoteKey(entry.job)) &&
        entry.branch.policy === "list not verified" &&
        findRep(entry.job.salesperson) &&
        (entry.price.charged ?? 0) <= 10_000,
    );
    expect(review).toBeTruthy();
    const reviewRep = findRep(review!.job.salesperson)!;
    const reviewResult = await validate(
      `quote=${encodeURIComponent(review!.job.zoho)}&rep=${INITIALS[reviewRep.id]}&commission=${review!.price.commission}`,
    );
    expect(reviewResult.body.status).toBe("needs_review");
    expect(reviewResult.body.flags).toContain("list not verified");
    expect(reviewResult.body.expectedCommission).toBe(review!.price.commission);
  });

  it("accepts the same check as JSON and ignores a credit-card override in the body", async () => {
    const sample = await validate("quote=WT-03656&rep=Dana");
    expect(sample.response.status).toBe(200);
    expect(sample.body.quote).toBe("WT-03656");
    expect(sample.body.rep).toBe("Dana Hojnacki");
    expect(sample.body.booksStatus).toBe("invoiced");
    expect(sample.body.dataFetchedAt).toBe(booksFreshnessIso(snapshot));

    const posted = await validatePost(
      new Request("http://localhost/api/v1/validate", {
        method: "POST",
        headers: auth(KEY, { "content-type": "application/json" }),
        body: JSON.stringify({
          quote: "WT-03656-QT01",
          rep: "DH",
          commission: sample.body.expectedCommission,
          paidByCreditCard: true,
        }),
      }),
    );
    expect(posted.status).toBe(200);
    const body = (await posted.json()) as { status: string; expectedCommission: number | null; flags: string[] };
    expect(body.expectedCommission).toBe(sample.body.expectedCommission);
    expect(body.status).toBe(sample.body.status);
    expect(body.flags).not.toContain("paid by credit card");

    const bad = await validate("quote=WT-03656&rep=Dana&commission=nope");
    expect(bad.response.status).toBe(400);
    expect(bad.body).toMatchObject({ error: "commission must be a finite number." });

    const empty = await validatePost(
      new Request("http://localhost/api/v1/validate", {
        method: "POST",
        headers: auth(KEY, { "content-type": "application/json" }),
        body: "{}",
      }),
    );
    expect(empty.status).toBe(400);

    const detail = await jobGet(
      new Request("http://localhost/api/v1/jobs/WT-03656", { headers: auth(KEY) }),
      { params: Promise.resolve({ quoteNumber: "WT-03656" }) },
    );
    const detailBody = (await detail.json()) as { jobs: Array<{ paidByCreditCard: boolean }> };
    expect(detailBody.jobs[0].paidByCreditCard).toBe(false);
  });

  it("treats the full quote as the wrong amount", async () => {
    const entry = described.find((item) => {
      const amount = item.price.charged;
      const quote = item.job.quoteAmount;
      const rep = findRep(item.job.salesperson);
      return (
        oneQuote.has(quoteKey(item.job)) &&
        item.branch.policy === "at/over list" &&
        item.branch.commissionable &&
        item.price.listVerified &&
        !item.price.needsReview &&
        !item.price.notSold &&
        item.job.commissionableAmountVerified !== false &&
        item.job.lineItemsAvailable !== false &&
        rep != null &&
        amount != null &&
        amount <= 10_000 &&
        quote != null &&
        Math.abs(quote - amount) > 0.01
      );
    });
    expect(entry).toBeTruthy();
    const rep = findRep(entry!.job.salesperson)!;
    const { body } = await validate(
      `quote=${encodeURIComponent(entry!.job.zoho)}&rep=${INITIALS[rep.id]}&amount=${entry!.job.quoteAmount}`,
    );
    expect(body.status).toBe("mismatch");
    expect(body.reasons.join(" ")).toContain("full quote");
  });
});
