import { creditCardFlagKey, flagForJob, type FlagJob } from "@/lib/credit-card-flag";

/**
 * Mike approves special pricing for undersold jobs (Jenny, 2026-12-18).
 * The name is the manager, not the admin who recorded the checkbox.
 */
export const MANAGER_APPROVER = "Mike";

export type StoredManagerApproval = {
  approved: boolean;
  approver: string;
  updatedBy: string;
  updatedAt: string;
  estimateNumber?: string | null;
  jobNumber?: string | null;
  quoteNumber?: string | null;
  jobId?: string | null;
};

export type ApprovalJob = FlagJob & {
  managerApproved?: boolean;
  managerApprover?: string | null;
};

export type ResolvedManagerApproval = {
  approved: boolean;
  approver: string | null;
  /** "recorded" is a server write. "snapshot" is the committed approval file. */
  source: "recorded" | "snapshot" | null;
};

/**
 * A recorded approve or unapprove wins. Otherwise the snapshot stamp from
 * data/source/manager-approvals.json applies. No record means not approved.
 */
export function managerApprovalForJob(
  job: ApprovalJob,
  records: Readonly<Record<string, StoredManagerApproval>>,
): ResolvedManagerApproval {
  const recorded = flagForJob(job, records);
  if (recorded) {
    return {
      approved: recorded.approved,
      approver: recorded.approved ? recorded.approver || MANAGER_APPROVER : null,
      source: "recorded",
    };
  }
  if (job.managerApproved === true) {
    return {
      approved: true,
      approver: job.managerApprover || MANAGER_APPROVER,
      source: "snapshot",
    };
  }
  return { approved: false, approver: null, source: null };
}

export function managerApprovalKey(job: FlagJob): string {
  return creditCardFlagKey(job);
}
