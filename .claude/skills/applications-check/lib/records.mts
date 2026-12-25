import { exit } from "../../job-triage/lib/cli.mts";
import { dumps, has, readJson, required } from "../../job-triage/lib/json.mts";
import { compareText, firstChars, lstrip, shown } from "../../job-triage/lib/text.mts";

type Text = string | null | undefined;
type Salary = { min?: number | null; max?: number | null; currency?: Text; period?: Text };

/** What two records are compared on. */
export type Posting = {
  company?: Text;
  title?: Text;
  link?: Text;
  description?: Text;
  salary?: Salary | null;
  keywords?: unknown[] | null;
  source?: string;
  unreadable?: unknown;
};

export type SeenAs = { ref: string; source: string; link: Text; board: Text; title: Text };

/** One vacancy of a triage.mts batch, or one application turned into the same shape. */
export type Vacancy = Posting & {
  ref: string;
  board?: Text;
  status?: Text;
  applied_at?: Text;
  notes?: Text;
  duplicate_of?: string;
  also_seen_as?: SeenAs[];
  [field: string]: unknown;
};

export type SuspectedGroup = { refs: string[]; containment?: number[]; [field: string]: unknown };
export type AgencyPair = { pair: string[]; containment: number; [field: string]: unknown };

export type Batch = {
  source?: string;
  clustered_at?: string;
  items?: Vacancy[];
  duplicates?: Vacancy[];
  suspected_duplicates?: SuspectedGroup[] | null;
  same_job_different_company?: AgencyPair[] | null;
  [field: string]: unknown;
};

export type Verdict = {
  ref: string;
  verdict?: string;
  reason?: Text;
  question?: Text;
  [field: string]: unknown;
};

/** One record of a get_my_applications answer. */
export type Application = {
  id?: string;
  status?: string;
  vacancyId?: string;
  updatedAt?: Text;
  notes?: Text;
  vacancy?: {
    id?: string;
    title?: Text;
    companyName?: Text;
    link?: Text;
    salary?: Salary | null;
    source?: { sitemapJobPostingIndexingSourceData?: { name?: Text } | null } | null;
  } | null;
};

/** An application in the batch shape that `cluster` reads. */
export type Tracked = Vacancy & {
  source_id: string;
  company: Text;
  title: Text;
  link: Text;
  description: string | null;
  location: Text;
  employment: unknown;
  published_at: Text;
  status: Text;
  notes: string | null;
  applied_at: string | null;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const everyRecord = (batch: Batch): Vacancy[] => [...(batch.items ?? []), ...(batch.duplicates ?? [])];

// --------------------------------------------------------------------------
// inputs
// --------------------------------------------------------------------------

/** A JSON object given inline or as the path of a file. */
export function loadJsonArg(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  return lstrip(value).startsWith("{") ? JSON.parse(value) : readJson(value);
}

/** Texts keyed by vacancy id, whether the file holds plain texts or whole get_vacancy answers. */
export const loadDescriptions = (value: string | null | undefined): Map<string, string> =>
  new Map(Object.entries(loadJsonArg(value)).map(([id, v]) => [id, descriptionOf(v)]));

function descriptionOf(value: unknown): string {
  if (!isObject(value)) return (value as Text) || "";
  const vacancy = (has(value, "vacancy") ? value.vacancy : value) as { descriptionText?: Text; description?: Text };
  return vacancy.descriptionText || vacancy.description || "";
}

export function loadVerdicts(path: string): Verdict[] {
  const saved = readJson<Verdict[] | { verdicts: Verdict[] }>(path);
  return Array.isArray(saved) ? saved : saved.verdicts;
}

export const loadBatch = (path: string | null | undefined): Batch => (path ? readJson<Batch>(path) : {});

/**
 * Accept whatever shape the get_my_applications answers were saved in.
 *
 * One response, a list of responses, or an object keyed by query string — they
 * all flatten to one pool, and every keeper is matched against all of it. A
 * keeper found by another keeper's query is still caught that way.
 */
export function flattenCandidates(payload: unknown): { applications: Application[]; truncated: object[] } {
  const byId = new Map<unknown, Application>();
  const truncated: object[] = [];
  const add = (app: Application) => void byId.set(app.id || app, app);

  const take = (answer: unknown, query: string | null) => {
    if (Array.isArray(answer)) {
      for (const one of answer) take(one, query);
    } else if (isObject(answer) && has(answer, "applications")) {
      const page = answer.applications as Application[];
      const { total } = answer;
      if (typeof total === "number" && total > page.length) truncated.push({ query, returned: page.length, total });
      page.forEach(add);
    } else if (isObject(answer) && has(answer, "vacancy")) {
      add(answer as Application); // a bare application record
    }
  };

  if (isObject(payload) && !has(payload, "applications")) {
    for (const [query, answer] of Object.entries(payload)) take(answer, query);
  } else {
    take(payload, null);
  }
  return { applications: [...byId.values()], truncated };
}

type StatusEvent = { applicationId: string; fromStatus?: Text; toStatus?: Text; createdAt?: Text };

const APPLIED_ONCE = new Set<Text>(["APPLIED", "REJECTED", "TEST_TASK", "INTERVIEW", "OFFER_MADE", "HIRED"]);

/** Every event in the saved get_application_events answers: one answer, or a list of pages. */
function statusEvents(saved: unknown): StatusEvent[] {
  const answers = Array.isArray(saved) ? saved : [saved];
  const events = answers.flatMap((answer) => (isObject(answer) && Array.isArray(answer.events) ? answer.events : answer));
  if (!answers.length || !events.every((event) => isObject(event) && typeof event.applicationId === "string")) {
    exit("--events must hold get_application_events answers as they came: one, or a list of pages");
  }
  const total = Math.max(0, ...answers.map((answer) => (isObject(answer) && typeof answer.total === "number" ? answer.total : 0)));
  if (total > events.length) exit(`--events holds ${events.length} of ${total} events: fetch every page (limit=100, page=2, 3, ...)`);
  return events as StatusEvent[];
}

/**
 * Ids of the applications decided on before they were archived: applied to at any time, or
 * declined by the candidate right before. A dismissal taken back since is not a decision.
 */
export function settledApplications(saved: unknown): Set<string> {
  const settled = new Set<string>();
  const archivedFrom = new Map<string, Text>();
  const inOrder = statusEvents(saved).sort((a, b) => compareText(a.createdAt ?? "", b.createdAt ?? ""));
  for (const { applicationId, fromStatus, toStatus } of inOrder) {
    if (APPLIED_ONCE.has(fromStatus) || APPLIED_ONCE.has(toStatus)) settled.add(applicationId);
    if (toStatus === "ARCHIVED") archivedFrom.set(applicationId, fromStatus);
  }
  for (const [id, status] of archivedFrom) if (status === "NOT_INTERESTED") settled.add(id);
  return settled;
}

export function refuseTruncated(truncated: object[]): void {
  if (!truncated.length) return;
  exit("these get_my_applications answers hold only part of their matches: "
    + `${dumps(truncated, { ascii: true })}. Fetch every page (page=2, 3, ... until `
    + "`total`) or narrow the query with distinctive words of the title, then "
    + "run again: a duplicate past the first page would be missed silently.");
}

/** One get_my_applications record -> the batch shape `cluster` reads. */
export function normaliseApplication(app: Application): Tracked {
  const vacancy = app.vacancy ?? {};
  const id = vacancy.id || required(app, "vacancyId");
  const { salary } = vacancy;
  return {
    ref: `onetap:${id}`,
    source: "onetap",
    source_id: id,
    title: vacancy.title,
    company: vacancy.companyName,
    location: null,
    workplace: null,
    experience: null,
    employment: null,
    published_at: null,
    salary: salary && Object.keys(salary).length
      ? { min: salary.min, max: salary.max, currency: salary.currency, period: salary.period }
      : null,
    salary_hints: [],
    keywords: [],
    description: null,
    link: vacancy.link,
    // What the pipeline half of this skill exists to protect: the record's
    // own status, and the note that says why it holds it.
    status: app.status,
    application_id: app.id,
    notes: app.notes || null,
    applied_at: (app.updatedAt || "").slice(0, 10) || null,
    board: vacancy.source?.sitemapJobPostingIndexingSourceData?.name,
  };
}

/** The note that tells a duplicate from a rejection on the merits when the status is read later. */
export function duplicateNote(
  of: { status?: Text; company?: Text; title?: Text; link?: Text; applied_at?: Text },
  matchedBy: string,
  whyKept: string,
): string {
  const since = of.applied_at ? ` since ${of.applied_at}` : "";
  const link = of.link ? ` - ${of.link}` : "";
  return firstChars(
    `Duplicate - already in the pipeline as ${shown(of.status)}${since}: `
    + `${shown(of.company)} / ${shown(of.title)}${link}. Matched on ${matchedBy}. `
    + `${whyKept}, so this is a duplicate rather than a rejection.`, 1000);
}
