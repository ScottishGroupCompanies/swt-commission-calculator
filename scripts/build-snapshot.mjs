/**
 * Package the bundled calculator snapshot from the prototype job export,
 * Zoho Books estimates, and the V-10.9 film catalog.
 *
 *   node scripts/build-snapshot.mjs
 *
 * Inputs:
 *   data/source/jobs.json              (from scripts/build_commission_data.py, or the checked-in export)
 *   data/source/books-estimates.json   (Books status, dates, salesperson, and line items)
 *   data/source/swt-film-catalog.csv
 *   data/source/manager-approvals.json (approved quote numbers; stamped onto jobs)
 * Output:
 *   src/data/snapshot.json
 *
 * Every 2026 estimate in books-estimates.json that is not already in jobs.json
 * is added. Film matching and square feet come from scripts/books_jobs.py,
 * which uses scripts/build_commission_data.py. Commission dollars on the
 * source jobs are ignored. The app recalculates with src/lib/commission.ts.
 *
 * Requires python3. Does not call Zoho.
 *
 * Books clears acceptedDate when a quote is invoiced. If this file already
 * has a sold date for that quote, the build keeps it and writes it back.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeAcceptedDate,
  patchNullAcceptedDate,
  resolveAcceptedDate,
} from "./merge-estimates.mjs";
import { applyManagerApprovals } from "./manager-approvals.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jobsPath = path.join(root, "data/source/jobs.json");
const booksPath = path.join(root, "data/source/books-estimates.json");
const catalogPath = path.join(root, "data/source/swt-film-catalog.csv");
const approvalsPath = path.join(root, "data/source/manager-approvals.json");
const outPath = path.join(root, "src/data/snapshot.json");

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function formatAcceptedDate(iso) {
  if (!iso) return "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return iso;
  return `${Number(match[2])}/${Number(match[3])}/${match[1]}`;
}

function monthSoldFromAccepted(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  if (!match) return "";
  const month = Number(match[2]);
  return `${month}-${MONTHS[month - 1]}`;
}

function num(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseCatalog(csv) {
  const lines = csv.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const header = lines[0].split(",");
  const index = Object.fromEntries(header.map((name, i) => [name, i]));
  const films = lines.slice(1).map((line) => {
    const cols = line.split(",");
    const cost = num(cols[index.cost_per_sf]);
    return {
      manufacturer: cols[index.manufacturer],
      product: cols[index.product],
      costPerSf: cost ?? 0,
      pricingGroup: Number(cols[index.pricing_group]),
      sellPerSf: Number(cols[index.sell_per_sf]),
    };
  });
  if (films.length !== 307) {
    throw new Error(`Expected 307 catalog films, found ${films.length}`);
  }
  for (const film of films) {
    if (!film.product || !Number.isFinite(film.sellPerSf) || !Number.isFinite(film.pricingGroup)) {
      throw new Error(`Bad catalog row: ${JSON.stringify(film)}`);
    }
  }
  return films;
}

function mapPricedLine(line, fallbackReason) {
  return {
    name: line.name || "",
    description: line.description || "",
    amount: num(line.amount) ?? 0,
    category: line.category || null,
    reason: line.reason || fallbackReason,
  };
}

function mapFilm(film) {
  const addons = film.addons || {};
  return {
    itemName: film.itemName || "",
    description: film.description || "",
    film: film.film || null,
    catalogProduct: film.catalogProduct || null,
    sellPerSf: num(film.sellPerSf),
    pricingGroup: film.pricingGroup == null ? null : Number(film.pricingGroup),
    sf: num(film.sf),
    lineAmount: num(film.lineAmount),
    lump: Boolean(film.lump),
    removal: Boolean(addons.removal),
    cBond: Boolean(addons.cbond),
    french: Boolean(addons.french),
  };
}

const source = JSON.parse(readFileSync(jobsPath, "utf8"));
const booksRaw = readFileSync(booksPath, "utf8");
const books = JSON.parse(booksRaw);
const previousAccepted = loadPreviousAcceptedDates(outPath);
const supplemental = JSON.parse(
  execFileSync("python3", [path.join(root, "scripts/books_jobs.py")], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  }),
);
const byEstimateId = new Map(
  (books.estimates || []).map((estimate) => [estimate.estimateId, estimate]),
);
const catalog = parseCatalog(readFileSync(catalogPath, "utf8"));
const preservedAcceptedDates = [];
const jobs = [...(source.jobs || []), ...(supplemental.jobs || [])].map((job) => {
  const quote = byEstimateId.get(job.estimateId) || null;
  const previousAcceptedDate = previousAcceptedDateFor(previousAccepted, job, quote);
  const acceptedDate = resolveAcceptedDate({
    status: quote?.status || job.quoteStatus || null,
    quoteAcceptedDate: quote?.acceptedDate ?? null,
    jobAcceptedDate: job.acceptedDate ?? null,
    previousAcceptedDate,
  });
  if (
    quote?.estimateNumber &&
    !normalizeAcceptedDate(quote.acceptedDate) &&
    acceptedDate &&
    acceptedDate === normalizeAcceptedDate(previousAcceptedDate) &&
    !normalizeAcceptedDate(job.acceptedDate)
  ) {
    preservedAcceptedDates.push({
      estimateNumber: quote.estimateNumber,
      acceptedDate,
    });
  }
  return {
    id: job.id,
    client: job.client || "",
    zoho: job.zoho || "",
    jobNumber: job.jobNumber || "",
    designer: job.designer,
    salesperson: quote?.salesperson || job.salesperson || null,
    location: job.location || "",
    dateSold: formatAcceptedDate(acceptedDate),
    acceptedDate,
    monthSold: monthSoldFromAccepted(acceptedDate),
    jobType: job.jobType || "",
    filmType: job.filmType || "",
    charged: num(job.charged),
    quoteAmount: job.quoteAmount == null ? null : num(job.quoteAmount),
    commissionableAmount:
      job.commissionableAmount == null ? num(job.charged) : num(job.commissionableAmount),
    excludedLines: Array.isArray(job.excludedLines)
      ? job.excludedLines.map((line) => mapPricedLine(line, "Not classified"))
      : [],
    discountLines: Array.isArray(job.discountLines)
      ? job.discountLines.map((line) => mapPricedLine(line, "Discount"))
      : [],
    commissionableAmountVerified: job.commissionableAmountVerified !== false,
    lineItemsAvailable: job.lineItemsAvailable !== false,
    estimateId: job.estimateId || null,
    estimateNumber: quote?.estimateNumber || job.estimateNumber || null,
    quoteStatus: quote?.status || job.quoteStatus || null,
    films: (job.films || []).map(mapFilm),
  };
});

if (!source.asOf || !source.asOfIso) {
  throw new Error("jobs.json is missing asOf / asOfIso");
}
if (jobs.length < 1) throw new Error("jobs.json has no jobs");
if (jobs.some((job) => job.charged == null)) {
  throw new Error("A job is missing charged");
}

const approvalsFile = JSON.parse(readFileSync(approvalsPath, "utf8"));
const stamped = applyManagerApprovals(jobs, approvalsFile);

const snapshot = {
  asOf: source.asOf,
  asOfIso: source.asOfIso,
  source: "snapshot",
  pricingVersion: "V-10.9",
  booksAsOf: books.fetchedAt,
  note: "Zoho Books is the source of truth for quote status, accepted date, and salesperson. Commission is paid only when the quote status is accepted or invoiced. Charged amounts are the commissionable portion: window film, film removal, C-Bond, and labor-only install, minus discounts. Fees, travel, lifts, and other non-film extras are excluded. Commission is calculated in the app, not stored in this file.",
  catalog,
  jobs: stamped,
};

let booksAfterPreserve = booksRaw;
const seenPreserved = new Set();
for (const preserved of preservedAcceptedDates) {
  if (seenPreserved.has(preserved.estimateNumber)) continue;
  seenPreserved.add(preserved.estimateNumber);
  booksAfterPreserve = patchNullAcceptedDate(
    booksAfterPreserve,
    preserved.estimateNumber,
    preserved.acceptedDate,
  );
}
if (booksAfterPreserve !== booksRaw) {
  writeFileSync(booksPath, booksAfterPreserve);
}

mkdirSync(path.dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(snapshot));
console.log(
  JSON.stringify(
    {
      out: path.relative(root, outPath),
      asOf: snapshot.asOf,
      jobs: snapshot.jobs.length,
      catalog: snapshot.catalog.length,
      booksEstimates: byEstimateId.size,
      booksJobsAdded: (supplemental.jobs || []).length,
      missingLineItems: supplemental.missingLineItems || [],
      commissionableUnverified: stamped.filter((job) => job.commissionableAmountVerified === false).length,
      lineItemsMissing: stamped.filter((job) => job.lineItemsAvailable === false).length,
      managerApprovals: stamped.filter((job) => job.managerApproved).map((job) => job.zoho),
      withQuote: snapshot.jobs.filter((job) => job.quoteStatus).length,
      acceptedDatesPreserved: [...seenPreserved],
    },
    null,
    2,
  ),
);

function loadPreviousAcceptedDates(filePath) {
  const byId = new Map();
  const byNumber = new Map();
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { byId, byNumber };
    throw error;
  }
  const previous = JSON.parse(raw);
  for (const job of previous.jobs || []) {
    const date = normalizeAcceptedDate(job.acceptedDate);
    if (!date) continue;
    if (job.estimateId) byId.set(String(job.estimateId), date);
    if (job.estimateNumber) byNumber.set(String(job.estimateNumber), date);
  }
  return { byId, byNumber };
}

function previousAcceptedDateFor(previous, job, quote) {
  const ids = [quote?.estimateId, job.estimateId].filter(Boolean).map(String);
  for (const id of ids) {
    const date = previous.byId.get(id);
    if (date) return date;
  }
  const numbers = [quote?.estimateNumber, job.estimateNumber].filter(Boolean).map(String);
  for (const number of numbers) {
    const date = previous.byNumber.get(number);
    if (date) return date;
  }
  return null;
}
