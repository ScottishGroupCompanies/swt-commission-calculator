import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  mergeAcceptedDate,
  mergeEstimate,
  mergeEstimates,
  patchNullAcceptedDate,
  resolveAcceptedDate,
} from "../../scripts/merge-estimates.mjs";

const restored = [
  ["WT-03681-QT01", "2026-12-09"],
  ["WT-03670-QT01", "2026-12-10"],
  ["WT-03646-QT01", "2026-11-18"],
  ["WT-03628-QT01", "2026-11-30"],
  ["WT-03597-QT01", "2026-11-04"],
  ["WT-03602-QT02", "2026-11-03"],
] as const;

describe("mergeAcceptedDate", () => {
  it("preserves acceptedDate when an accepted quote becomes invoiced with a null acceptedDate", () => {
    for (const [estimateNumber, acceptedDate] of restored) {
      const merged = mergeEstimate(
        {
          estimateId: estimateNumber,
          estimateNumber,
          status: "accepted",
          acceptedDate,
          total: 10,
        },
        {
          estimateId: estimateNumber,
          estimateNumber,
          status: "invoiced",
          acceptedDate: null,
          total: 12,
        },
      );
      expect(merged.acceptedDate).toBe(acceptedDate);
      expect(merged.status).toBe("invoiced");
      expect(merged.total).toBe(12);
      expect(
        resolveAcceptedDate({
          status: "invoiced",
          quoteAcceptedDate: null,
          jobAcceptedDate: null,
          previousAcceptedDate: acceptedDate,
        }),
      ).toBe(acceptedDate);
    }
  });

  it("keeps an incoming sold date and does not invent one", () => {
    expect(mergeAcceptedDate("2026-11-04", { status: "invoiced", acceptedDate: "2026-12-01" })).toBe(
      "2026-12-01",
    );
    expect(mergeAcceptedDate("2026-11-04", { status: "accepted", acceptedDate: null })).toBe("2026-11-04");
    expect(mergeAcceptedDate(null, { status: "invoiced", acceptedDate: null })).toBeNull();
    expect(mergeAcceptedDate("2026-11-04", { status: "expired", acceptedDate: null })).toBeNull();
  });

  it("clears acceptedDate when the quote becomes declined, draft, or sent", () => {
    for (const status of ["declined", "draft", "sent"]) {
      expect(mergeAcceptedDate("2026-11-04", { status, acceptedDate: null })).toBeNull();
      expect(mergeAcceptedDate("2026-11-04", { status, acceptedDate: "2026-11-04" })).toBeNull();
      expect(
        resolveAcceptedDate({
          status,
          quoteAcceptedDate: null,
          jobAcceptedDate: null,
          previousAcceptedDate: "2026-11-04",
        }),
      ).toBeNull();
    }
  });

  it("still uses a sheet date already on the job", () => {
    expect(
      resolveAcceptedDate({
        status: "sent",
        quoteAcceptedDate: null,
        jobAcceptedDate: "2026-11-01",
        previousAcceptedDate: "2026-10-01",
      }),
    ).toBe("2026-11-01");
  });
});

describe("mergeEstimates", () => {
  it("matches an incoming estimate to the stored quote by id", () => {
    const merged = mergeEstimates(
      [{ estimateId: "4995712000040305017", estimateNumber: "WT-03597-QT01", status: "accepted", acceptedDate: "2026-11-04" }],
      [{ estimateId: "4995712000040305017", estimateNumber: "WT-03597-QT01", status: "invoiced", acceptedDate: null }],
    );
    expect(merged).toEqual([
      {
        estimateId: "4995712000040305017",
        estimateNumber: "WT-03597-QT01",
        status: "invoiced",
        acceptedDate: "2026-11-04",
      },
    ]);
  });

  it("merges two files from the command line", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "merge-estimates-"));
    const existingPath = path.join(dir, "existing.json");
    const incomingPath = path.join(dir, "incoming.json");
    writeFileSync(
      existingPath,
      JSON.stringify({
        source: "zoho-books",
        estimates: [
          { estimateId: "1", estimateNumber: "WT-03628-QT01", status: "accepted", acceptedDate: "2026-11-30" },
        ],
      }),
    );
    writeFileSync(
      incomingPath,
      JSON.stringify({
        source: "zoho-books",
        fetchedAt: "2026-12-11T14:10:37.902Z",
        estimates: [
          { estimateId: "1", estimateNumber: "WT-03628-QT01", status: "invoiced", acceptedDate: null },
        ],
      }),
    );
    const raw = execFileSync("node", [path.join(process.cwd(), "scripts/merge-estimates.mjs"), existingPath, incomingPath], {
      encoding: "utf8",
    });
    const merged = JSON.parse(raw);
    expect(merged.fetchedAt).toBe("2026-12-11T14:10:37.902Z");
    expect(merged.estimates[0].acceptedDate).toBe("2026-11-30");
    expect(merged.estimates[0].status).toBe("invoiced");
  });
});

describe("patchNullAcceptedDate", () => {
  it("fills a null sold date without rewriting the rest of the document", () => {
    const raw =
      '{"estimateNumber":"WT-03602-QT02","status":"invoiced","acceptedDate":null,"description":"A\\u00a0B","lineItems":[]}';
    const next = patchNullAcceptedDate(raw, "WT-03602-QT02", "2026-11-03");
    expect(next).toBe(
      '{"estimateNumber":"WT-03602-QT02","status":"invoiced","acceptedDate":"2026-11-03","description":"A\\u00a0B","lineItems":[]}',
    );
    expect(patchNullAcceptedDate(raw, "WT-03602-QT02", "2026-11-03")).not.toBe(raw);
    const sent =
      '{"estimateNumber":"WT-03602-QT02","status":"sent","acceptedDate":null,"lineItems":[]}';
    expect(patchNullAcceptedDate(sent, "WT-03602-QT02", "2026-11-03")).toBe(sent);
  });
});
