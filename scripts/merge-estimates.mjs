/**
 * Merge Zoho Books estimates without losing a sold date.
 *
 * Books clears acceptedDate when a quote moves from accepted to invoiced.
 * A later sync that writes that null used to erase dateSold. Keep the stored
 * date while the quote stays accepted or invoiced. Clear it when the status
 * becomes declined, draft, or sent.
 *
 *   node scripts/merge-estimates.mjs existing.json incoming.json > merged.json
 *
 * The script does not call Zoho. Incoming fields win, except acceptedDate,
 * which follows the rule above. Estimates present only in the existing file
 * are left out, matching a full Books read.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const CLEAR_STATUSES = new Set(["declined", "draft", "sent"]);
const KEEP_STATUSES = new Set(["invoiced", "accepted"]);

export function normalizeAcceptedDate(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function statusOf(estimate) {
  return String(estimate?.status ?? "").trim().toLowerCase();
}

/**
 * @param {string | null | undefined} existingDate
 * @param {{ status?: string | null, acceptedDate?: string | null }} incoming
 * @returns {string | null}
 */
export function mergeAcceptedDate(existingDate, incoming) {
  const status = statusOf(incoming);
  // Declined, draft, and sent are not sold. Drop the stored date even when
  // the incoming read still carries the old one.
  if (CLEAR_STATUSES.has(status)) return null;
  const incomingDate = normalizeAcceptedDate(incoming?.acceptedDate);
  if (incomingDate) return incomingDate;
  if (KEEP_STATUSES.has(status)) return normalizeAcceptedDate(existingDate);
  return null;
}

/**
 * Date sold for one snapshot job.
 * A Books or sheet date already on the job wins. When both are empty and the
 * quote is accepted or invoiced, keep the previous snapshot date.
 */
export function resolveAcceptedDate({
  status,
  quoteAcceptedDate,
  jobAcceptedDate,
  previousAcceptedDate,
}) {
  const quoteDate = normalizeAcceptedDate(quoteAcceptedDate);
  const jobDate = normalizeAcceptedDate(jobAcceptedDate);
  if (quoteDate || jobDate) return quoteDate || jobDate;
  return mergeAcceptedDate(previousAcceptedDate, { status, acceptedDate: null });
}

export function mergeEstimate(existing, incoming) {
  if (!incoming || typeof incoming !== "object") return existing ?? incoming;
  const acceptedDate = mergeAcceptedDate(existing?.acceptedDate, incoming);
  if (!existing) return { ...incoming, acceptedDate };
  return { ...existing, ...incoming, acceptedDate };
}

export function mergeEstimates(existingEstimates, incomingEstimates) {
  const byId = new Map();
  const byNumber = new Map();
  for (const estimate of existingEstimates || []) {
    if (!estimate || typeof estimate !== "object") continue;
    if (estimate.estimateId != null && estimate.estimateId !== "") {
      byId.set(String(estimate.estimateId), estimate);
    }
    if (estimate.estimateNumber) byNumber.set(String(estimate.estimateNumber), estimate);
  }
  return (incomingEstimates || []).map((incoming) => {
    if (!incoming || typeof incoming !== "object") return incoming;
    const id = incoming.estimateId != null && incoming.estimateId !== "" ? String(incoming.estimateId) : "";
    const number = incoming.estimateNumber ? String(incoming.estimateNumber) : "";
    const existing = (id && byId.get(id)) || (number && byNumber.get(number)) || null;
    return mergeEstimate(existing, incoming);
  });
}

/**
 * Fill one null acceptedDate in a compact books-estimates.json document.
 * Leaves the rest of the file bytes alone. No change when the quote is not
 * accepted or invoiced, or when a date is already stored.
 */
export function patchNullAcceptedDate(raw, estimateNumber, acceptedDate) {
  const date = normalizeAcceptedDate(acceptedDate);
  if (!date || !estimateNumber) return raw;
  const marker = `"estimateNumber":${JSON.stringify(estimateNumber)}`;
  const start = raw.indexOf(marker);
  if (start < 0) return raw;
  const after = start + marker.length;
  const lineItems = raw.indexOf('"lineItems"', after);
  const nextEstimate = raw.indexOf('"estimateNumber":', after);
  let end = raw.length;
  if (lineItems >= 0) end = Math.min(end, lineItems);
  if (nextEstimate >= 0) end = Math.min(end, nextEstimate);
  const slice = raw.slice(start, end);
  if (!/"status"\s*:\s*"(invoiced|accepted)"/.test(slice)) return raw;
  const match = /"acceptedDate"\s*:\s*null/.exec(slice);
  if (!match) return raw;
  const replacement = `"acceptedDate":${JSON.stringify(date)}`;
  return raw.slice(0, start) + slice.slice(0, match.index) + replacement + slice.slice(match.index + match[0].length) + raw.slice(end);
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isMain()) {
  const [existingPath, incomingPath] = process.argv.slice(2);
  if (!existingPath || !incomingPath) {
    console.error("Usage: node scripts/merge-estimates.mjs <existing.json> <incoming.json>");
    process.exit(1);
  }
  const existing = JSON.parse(readFileSync(existingPath, "utf8"));
  const incoming = JSON.parse(readFileSync(incomingPath, "utf8"));
  const merged = {
    ...existing,
    ...incoming,
    estimates: mergeEstimates(existing.estimates, incoming.estimates),
  };
  process.stdout.write(JSON.stringify(merged));
}
