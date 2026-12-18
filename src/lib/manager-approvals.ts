import "server-only";
import { get, list, put } from "@vercel/blob";
import { normalizeFlagKey } from "@/lib/credit-card-flag";
import {
  managerApprovalKey,
  type ApprovalJob,
  type StoredManagerApproval,
} from "@/lib/manager-approval";

export type ManagerApprovalRecord = StoredManagerApproval & { key: string };

/**
 * Private Vercel Blob prefix. Same store as the credit-card flags, separate
 * prefix, so a snapshot rebuild cannot wipe an approve or unapprove.
 * Nothing under this prefix is committed. The committed list is
 * data/source/manager-approvals.json, which the snapshot build stamps.
 * A record here overrides that stamp.
 */
export const MANAGER_APPROVAL_PREFIX = "swt-manager-approvals/";

const memory = new Map<string, ManagerApprovalRecord>();
let blobReadFailed = false;

export function resetManagerApprovalsForTests(): void {
  memory.clear();
  blobReadFailed = false;
}

/** True when the private Blob store is configured and the last read succeeded. */
export function managerApprovalsReadable(): boolean {
  return blobEnabled() && !blobReadFailed;
}

function blobEnabled(): boolean {
  if (process.env.VITEST) return false;
  return Boolean(
    process.env.BLOB_READ_WRITE_TOKEN ||
      (process.env.BLOB_STORE_ID && (process.env.VERCEL || process.env.VERCEL_OIDC_TOKEN)),
  );
}

export function approvalPathname(key: string): string {
  const safe = normalizeFlagKey(key).replace(/[^A-Z0-9._-]/g, "_").slice(0, 80);
  return `${MANAGER_APPROVAL_PREFIX}${safe}.json`;
}

function parseApproval(text: string, fallbackKey: string): ManagerApprovalRecord | null {
  try {
    const parsed = JSON.parse(text) as Partial<ManagerApprovalRecord>;
    const key = normalizeFlagKey(parsed.key) || normalizeFlagKey(fallbackKey);
    if (!key || typeof parsed.approved !== "boolean") return null;
    if (typeof parsed.approver !== "string" || !parsed.approver.trim()) return null;
    if (typeof parsed.updatedBy !== "string" || typeof parsed.updatedAt !== "string") return null;
    return {
      key,
      approved: parsed.approved,
      approver: parsed.approver.trim().slice(0, 80),
      updatedBy: parsed.updatedBy.slice(0, 80),
      updatedAt: parsed.updatedAt,
      estimateNumber: parsed.estimateNumber ?? null,
      jobNumber: parsed.jobNumber ?? null,
      quoteNumber: parsed.quoteNumber ?? null,
      jobId: parsed.jobId ?? null,
    };
  } catch {
    return null;
  }
}

async function readBlobText(pathname: string): Promise<string | null> {
  const result = await get(pathname, { access: "private", useCache: false });
  if (!result || result.statusCode !== 200 || !result.stream) return null;
  return new Response(result.stream).text();
}

async function readBlobApprovals(): Promise<ManagerApprovalRecord[]> {
  if (!blobEnabled()) return [];
  try {
    const blobs: { pathname: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix: MANAGER_APPROVAL_PREFIX, limit: 1000, cursor });
      blobs.push(...page.blobs);
      cursor = page.hasMore ? page.cursor : undefined;
      if (blobs.length >= 5000) break;
    } while (cursor);
    const records = await Promise.all(
      blobs.map(async (blob) => {
        try {
          const text = await readBlobText(blob.pathname);
          if (!text) return null;
          const fallback = blob.pathname.slice(MANAGER_APPROVAL_PREFIX.length).replace(/\.json$/i, "");
          return parseApproval(text, fallback);
        } catch {
          return null;
        }
      }),
    );
    blobReadFailed = false;
    return records.filter((record): record is ManagerApprovalRecord => record != null);
  } catch {
    blobReadFailed = true;
    console.error(JSON.stringify({ source: "swt-manager-approvals", error: "read-failed" }));
    return [];
  }
}

/** Blob plus same-instance writes. Memory wins so a toggle is visible immediately. */
export async function readManagerApprovals(): Promise<Record<string, ManagerApprovalRecord>> {
  const merged: Record<string, ManagerApprovalRecord> = {};
  for (const record of await readBlobApprovals()) merged[record.key] = record;
  for (const record of memory.values()) merged[record.key] = record;
  return merged;
}

export async function readManagerApproval(job: ApprovalJob): Promise<ManagerApprovalRecord | null> {
  const records = await readManagerApprovals();
  const primary = managerApprovalKey(job);
  return (primary && records[primary]) || null;
}

/**
 * Persist one approve or unapprove. Returns false when production has no
 * private blob store, so the caller does not tell the admin it was saved.
 */
export async function writeManagerApproval(record: ManagerApprovalRecord): Promise<boolean> {
  const key = normalizeFlagKey(record.key);
  if (!key || typeof record.approved !== "boolean") return false;
  const approver = record.approver.trim();
  if (!approver) return false;
  const stored: ManagerApprovalRecord = { ...record, key, approver: approver.slice(0, 80) };
  const previous = memory.get(key);
  memory.set(key, stored);
  if (!blobEnabled()) {
    return process.env.NODE_ENV !== "production";
  }
  try {
    await put(approvalPathname(key), JSON.stringify(stored), {
      access: "private",
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 60,
    });
    return true;
  } catch {
    if (previous) memory.set(key, previous);
    else memory.delete(key);
    console.error(JSON.stringify({ source: "swt-manager-approvals", error: "persist-failed" }));
    return false;
  }
}
