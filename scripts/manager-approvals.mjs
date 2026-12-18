/**
 * Stamp data/source/manager-approvals.json onto snapshot jobs.
 *
 * Quote numbers only. A number with no -QT or -CO suffix matches that base
 * key. A number that includes the suffix matches only that estimate, so
 * WT-03684-QT01 does not approve WT-03684-CO01. Zero matches or more than
 * one match throws. The build does not guess.
 */

export function normalizeQuoteKey(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
}

export function quoteBaseKey(value) {
  return normalizeQuoteKey(value).replace(/-(QT|CO)\d+$/, "");
}

export function jobMatchesApproval(job, quoteNumber) {
  const raw = normalizeQuoteKey(quoteNumber);
  if (!raw) return false;
  const fields = [job.zoho, job.estimateNumber, job.jobNumber, job.id];
  if (fields.some((value) => normalizeQuoteKey(value) === raw)) return true;
  if (/-(QT|CO)\d+$/.test(raw)) return false;
  const base = quoteBaseKey(raw);
  if (!base) return false;
  return [job.zoho, job.estimateNumber, job.jobNumber].some((value) => quoteBaseKey(value) === base);
}

function requireDate(value, label) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new Error(`${label} needs approvedOn as YYYY-MM-DD.`);
  }
  return text;
}

/**
 * Return a new job list. Approved jobs gain managerApproved, managerApprover,
 * and managerApprovedOn. Other jobs are copied unchanged.
 */
export function applyManagerApprovals(jobs, file) {
  if (!file || !Array.isArray(file.approvals)) {
    throw new Error("manager-approvals.json is missing an approvals array.");
  }
  const stamped = jobs.map((job) => ({ ...job }));
  const used = new Set();
  file.approvals.forEach((approval, index) => {
    const quoteNumber = normalizeQuoteKey(approval?.quoteNumber);
    const label = `manager-approvals.json approvals[${index}]${quoteNumber ? ` (${quoteNumber})` : ""}`;
    if (!quoteNumber) throw new Error(`${label} is missing quoteNumber.`);
    const approver = String(approval.approver || "").trim();
    if (!approver) throw new Error(`${label} is missing an approver.`);
    const approvedOn = requireDate(approval.approvedOn, label);
    const matches = [];
    stamped.forEach((job, jobIndex) => {
      if (jobMatchesApproval(job, quoteNumber)) matches.push(jobIndex);
    });
    if (matches.length === 0) {
      throw new Error(`${label} matches no snapshot job.`);
    }
    if (matches.length > 1) {
      const names = matches
        .map((jobIndex) => stamped[jobIndex].estimateNumber || stamped[jobIndex].zoho || stamped[jobIndex].id)
        .join(", ");
      throw new Error(
        `${label} matches ${matches.length} jobs (${names}). Approve one estimate number, not the shared base key.`,
      );
    }
    if (used.has(matches[0])) {
      const job = stamped[matches[0]];
      throw new Error(`${label} approves ${job.estimateNumber || job.zoho || job.id} more than once.`);
    }
    used.add(matches[0]);
    const job = stamped[matches[0]];
    const expectedRep = String(approval.salesperson || "").trim();
    if (expectedRep) {
      const actual = String(job.salesperson || "").trim();
      if (actual.toLowerCase() !== expectedRep.toLowerCase()) {
        throw new Error(
          `${label} is listed for ${expectedRep}, but the snapshot salesperson is ${actual || "missing"}.`,
        );
      }
    }
    job.managerApproved = true;
    job.managerApprover = approver;
    job.managerApprovedOn = approvedOn;
  });
  return stamped;
}
