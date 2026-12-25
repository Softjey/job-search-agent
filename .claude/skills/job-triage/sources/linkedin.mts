import { spawn, spawnSync } from "node:child_process";
import {
  accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync,
  statSync, writeSync,
} from "node:fs";
import { delimiter, join, relative, resolve as absolute } from "node:path";
import { fileURLToPath } from "node:url";
import * as dataDir from "../data-dir.mts";
import { command, exit, Exit, log, print, runIfMain, runProgram, type Option, type Program } from "../lib/cli.mts";
import {
  DAY, SECOND, daysBetween, isoDate, midnight, mustParseIso, now as currentTime, nowIso, parseIso, plus, toIso, wallAsUtc,
  type DateTime,
} from "../lib/dates.mts";
import { unescapeHtml } from "../lib/html.mts";
import { HttpError, NetworkError, send } from "../lib/http.mts";
import { Float, dumps, has, readJson, readText, required, writeJsonAtomic } from "../lib/json.mts";
import {
  SPACE, WORD_END, collapseSpaces, compareText, firstChars, fixed, general, quoted, roundHalfEven, sortedText, splitLines,
  strip, stripChars,
} from "../lib/text.mts";

const DOC = `Pull vacancies off LinkedIn's public jobs-guest endpoints.

No login, no cookies, no LinkedIn session — the two endpoints used here are the
ones that serve LinkedIn's logged-out job pages, and they answer plain HTML:

  seeMoreJobPostings/search  -> a page of 10 job cards
  jobPosting/<jobId>         -> one full posting, description included

Subcommands
  collect  search and fetch together, interruptible and resumable — the one
           to use for a real run. Detached by default: it returns at once and
           the run goes on without this terminal (see collect, collectRun)
  collect-status
           whether a collect runs, how far it got, how it ended, what next
  search   run the configured queries, drop anything already in the ledger,
           print the new job ids as JSON
  fetch    fetch full postings for job ids, print them as JSON
  record   append verdicts to the ledger so the next run skips them
  ledger   summarise what has been judged so far

Only Node's standard library. Run with node, no install step.`;

const filtersPath = () => dataDir.resolve("linkedin", "filters.json");
const ledgerPath = () => dataDir.resolve("linkedin", "ledger.json");
const collectedPath = () => dataDir.resolve("linkedin", "collected.json");

export const SEARCH_URL = "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search";
const postingUrl = (jobId: string) => `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${jobId}`;

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
  + "(KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

const PAGE_SIZE = 10; // the endpoint returns 10 cards regardless of what you ask
const MAX_START = 975; // start=1000 answers 400
const MAX_PAGES = Math.floor(MAX_START / PAGE_SIZE) + 1; // the backstop; the empty page ends it first
const STALL_PAGES = 2; // consecutive all-repeat pages before calling it done
// Parallel description fetches. Guest reads carry no cookies, so the account
// is never exposed, but the IP is the one the candidate's browser uses and
// LinkedIn throttles bursts - so the ceiling stays low whatever is asked for.
const MAX_FETCH_WORKERS = 4;
const SNAPSHOT_EVERY = 25; // collect rewrites its output after this many descriptions

// --------------------------------------------------------------------------
// records
// --------------------------------------------------------------------------

export type Card = {
  job_id: string;
  link: string;
  title: string | null;
  company: string | null;
  location: string | null;
  posted_at: string | null;
  queries?: string[];
  expected_workplace?: string[];
  location_group?: string;
};

export type Job = {
  job_id: string;
  link: string;
  title?: string | null;
  company?: string | null;
  company_link?: string | null;
  location?: string | null;
  posted_text?: string | null;
  applicants?: string | null;
  description?: string | null;
  criteria?: Map<string, string> | Record<string, string>;
  seniority?: string | null;
  employment_type?: string | null;
  industries?: string | null;
  salary_text?: string | null;
  salary_hints?: string[];
  ok: boolean;
  error?: string;
} & Partial<Pick<Card, "posted_at" | "queries" | "expected_workplace" | "location_group">>;

export type LedgerRecord = {
  job_id: string;
  link?: string;
  title?: string | null;
  company?: string | null;
  verdict?: string;
  reason?: string | null;
  onetap_vacancy_id?: string | null;
  linkedin_action?: string | null;
  judged_at?: string | null;
};
export type Ledger = { jobs: Record<string, LedgerRecord> };

type LocationGroup = {
  name: string;
  label?: string;
  workplace?: string[] | null;
  geoId?: string;
  location?: string;
  maxPages?: number | null;
};
export type Filters = {
  backend?: string;
  defaults?: { timePosted?: (string | null)[]; sortBy?: string; maxPages?: number | null };
  keywords: string[];
  locations: LocationGroup[];
  exclude_keywords?: Record<string, unknown>;
  geo_ids?: Record<string, string>;
  default_country?: string;
  sync?: object;
};

export type Query = {
  name: string;
  params: Record<string, string>;
  expected_workplace: string[];
  location_group: string;
  location_label: string;
  keyword: string;
  also_covers: string[];
  max_pages: number | null;
};

type Gap = { from: string; to: string; last_run: string };
export type SearchWindow = {
  origin: string | null;
  f_TPR: string | null;
  cutoff: string | null;
  last_run: string | null;
  gap: Gap | null;
};

/** Days collected by no run, from one moment to another. */
type Stretch = { from: string; to: string };
/**
 * Up to when LinkedIn was collected with every query, null when it never was, and the
 * stretches before that which no run covered. Its own file, not a part of the ledger:
 * a collect writes it while the ledger is being written by the judging.
 */
type Collected = { through: string | null; gaps: Stretch[]; pending?: Pending };
/** The last run that counted, while its postings may still be unjudged: they live only in its snapshot. */
type Pending = { snapshot: string; job_ids: string[]; before: Collected };

type Position<Found = Map<string, Card>> = { start: number; stalled: number; found: Found };
type Tally = { already_judged: number; stale: number };
type Fingerprint = { queries: string[]; max_age_days: number | null; max_pages: number | null };
type State = {
  fingerprint: Fingerprint;
  started_at: string;
  complete: boolean;
  searched: string[];
  current: ({ name: string } & Position<Map<string, Card> | Record<string, Card>>) | null;
  seen: Map<string, Card> | Record<string, Card>;
  new: string[];
  tally: Tally;
  window?: SearchWindow;
  /** The earliest moment every query searched so far reaches back to; null: no limit. */
  reaches_back_to?: string | null;
  /** The run is in collected.json, so a gap it left is reported from there. */
  recorded?: boolean;
};

type RunFlags = {
  query: string[] | null;
  location: string[] | null;
  keyword: string[] | null;
  max_age_days: number | null;
  max_pages: number | null;
  since_days: number | null;
};
type Status = {
  pid?: number | null;
  started_at?: string;
  ended_at?: string;
  exit_code?: number;
  reason?: string;
  detail?: string | null;
  flags?: Partial<RunFlags>;
  workers?: number | null;
  detached?: boolean;
  sleep_guard?: string | null;
  queries_done_at_start?: number;
};
type Snapshot = {
  fetched_at: string;
  complete: boolean;
  not_yet_fetched: number;
  requested: number;
  jobs: Job[];
  [field: string]: unknown;
};

// --------------------------------------------------------------------------
// the outside world
// --------------------------------------------------------------------------

/** Everything that reaches outside this process, in one place so the tests can replace it. */
export const io = {
  /** The one HTTP request: decoded text, or HttpError / NetworkError. */
  async request(url: string): Promise<string> {
    const res = await send(url, {
      headers: {
        "User-Agent": UA,
        Accept: "text/html,application/xhtml+xml",
        "Accept-Language": "en-US,en;q=0.9",
        "Accept-Encoding": "gzip",
      },
    });
    return res.body.toString("utf8");
  },
  /** Every pause between retries goes through here, so tests need not wait. */
  async sleep(seconds: number): Promise<void> {
    await new Promise((done) => setTimeout(done, seconds * 1000));
  },
  /**
   * LinkedIn throttles hard on bursts. Space the calls out.
   * With a `stop` the pause ends as soon as the run is interrupted.
   */
  async polite(stop?: Stop): Promise<void> {
    const delay = 1.1 + Math.random() * 1.3;
    await (stop ? stop.wait(delay) : new Promise((done) => setTimeout(done, delay * 1000)));
  },
  onSignal(signal: "SIGINT" | "SIGTERM", handler: () => void): void {
    process.on(signal, handler);
  },
  /** Starts a process in its own session, writing to `logPath`; returns its pid. */
  spawnDetached(cmd: string[], logPath: string): number | undefined {
    const [file = "", ...args] = cmd;
    const out = openSync(logPath, "a");
    const child = spawn(file, args, { detached: true, stdio: ["ignore", out, out] });
    child.unref();
    closeSync(out);
    return child.pid;
  },
  /** Runs a short tool to its end; a tool that is missing or fails is no error. */
  runTool(cmd: string[]): void {
    const [file = "", ...args] = cmd;
    spawnSync(file, args, { stdio: "ignore", timeout: 15_000 });
  },
  isOnPath(name: string): boolean {
    return (process.env.PATH ?? "").split(delimiter).some((dir) => {
      const path = join(dir || ".", name);
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
  },
};

/** The run's stop flag, carrying why it was raised. */
export class Stop {
  isSet = false;
  reason: StopReason | null = null;
  detail: string | null = null;
  #waiting = new Set<() => void>();

  halt(reason: StopReason, detail: string | null = null): void {
    if (this.isSet) return;
    this.isSet = true;
    this.reason = reason;
    this.detail = detail;
    for (const wake of this.#waiting) wake();
  }

  wait(seconds: number): Promise<void> {
    if (this.isSet) return Promise.resolve();
    return new Promise((done) => {
      const wake = () => {
        clearTimeout(timer);
        this.#waiting.delete(wake);
        done();
      };
      const timer = setTimeout(wake, seconds * 1000);
      this.#waiting.add(wake);
    });
  }
}

// --------------------------------------------------------------------------
// http
// --------------------------------------------------------------------------

const monotonic = () => performance.now() / 1000;

// One cooldown shared by every worker: when LinkedIn answers 429, all the
// workers back off, not only the one that was told to.
export const cooldown = { until: 0 };

async function waitCooldown(): Promise<void> {
  for (let left = cooldown.until - monotonic(); left > 0; left = cooldown.until - monotonic()) {
    await io.sleep(left);
  }
}

// How long a run waits out a network that is gone (DNS, refused, reset, a
// timeout) before it stops. On 2026-12-12 a single DNS failure killed a run
// on query 16 of 21; a short outage has to be survivable, a long one has to
// end in a clean, resumable stop instead of an hour of retries.
export const NETWORK_WAIT_LIMIT = 600;
const NETWORK_FIRST_PAUSE = 5;
const NETWORK_MAX_PAUSE = 120;

/** The network did not come back within NETWORK_WAIT_LIMIT seconds. */
export class NetworkDown extends Error {
  override name = "NetworkDown";
}

/**
 * GET with backoff. Returns decoded text, or null when the job is gone.
 *
 * An HTTP answer (429, 5xx) costs one of `tries`. A network failure does
 * not: it is retried with growing pauses for up to NETWORK_WAIT_LIMIT
 * seconds in all, and past that throws NetworkDown.
 */
async function get(url: string, tries = 4): Promise<string | null> {
  let delay = 2;
  let attempt = 0;
  let waited = 0;
  let pause = NETWORK_FIRST_PAUSE;
  while (attempt < tries) {
    await waitCooldown();
    try {
      return await io.request(url);
    } catch (error) {
      if (error instanceof HttpError) {
        // 404/410 means the posting was pulled; that is an answer, not a failure.
        if (error.status === 404 || error.status === 410) return null;
        // 429 and 5xx are worth waiting out.
        if (![429, 500, 502, 503, 504].includes(error.status) || attempt >= tries - 1) throw error;
        log(`  http ${error.status}, retrying in ${fixed(delay, 0)}s\n`);
        if (error.status === 429) cooldown.until = Math.max(cooldown.until, monotonic() + delay);
        await io.sleep(delay);
        delay *= 2;
        attempt += 1;
      } else if (error instanceof NetworkError) {
        if (waited >= NETWORK_WAIT_LIMIT) {
          throw new NetworkDown(`no network for ${fmtDuration(waited)}: ${error.message}`, { cause: error });
        }
        const step = Math.min(pause, NETWORK_MAX_PAUSE, NETWORK_WAIT_LIMIT - waited);
        log(`  network: ${error.message}, retrying in ${fixed(step, 0)}s (${fmtDuration(waited)} waited so far)\n`);
        await io.sleep(step);
        waited += step;
        pause *= 2;
      } else {
        throw error;
      }
    }
  }
  return null;
}

/** 12m05s — for progress lines on runs that take half an hour. */
export function fmtDuration(seconds: number): string {
  const whole = Math.trunc(seconds);
  return `${Math.floor(whole / 60)}m${String(whole % 60).padStart(2, "0")}s`;
}

// --------------------------------------------------------------------------
// html -> text
// --------------------------------------------------------------------------

const BR = new RegExp(`<br[${SPACE}]*/?>`, "giu");
const BLOCK_END = new RegExp(`</(p|div|h[1-6]|tr)[${SPACE}]*>`, "giu");
const LIST_END = new RegExp(`</(ul|ol)[${SPACE}]*>`, "giu");
const LIST_ITEM = new RegExp(`<li${WORD_END}[^>]*>`, "giu");
const SCRIPT_OR_STYLE = new RegExp(`<(script|style)${WORD_END}[\\s\\S]*?</\\1>`, "giu");

/**
 * Turn a description fragment into readable plain text.
 *
 * onetap's description field takes plain text with blank lines between
 * paragraphs, so <br> and <li> become newlines and everything else goes.
 */
export function stripTags(fragment: string): string {
  const text = fragment
    .replace(SCRIPT_OR_STYLE, " ")
    .replace(BR, "\n")
    .replace(BLOCK_END, "\n\n")
    .replace(LIST_ITEM, "\n- ")
    .replace(LIST_END, "\n")
    .replace(/<[^>]+>/g, "");
  return strip(unescapeHtml(text)
    .replaceAll("\u00a0", " ").replaceAll("\u200b", "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n"));
}

// Amounts as postings actually write them: "20 000 - 25 000 PLN", "150 zł/h",
// "€6,500/month", "PLN 18000-24000". Deliberately loose — these are hints for
// the reader, not a parsed figure. Gate 4 still reads the line in context.
const S = `[${SPACE}]`;
const AMOUNT = "\\p{Nd}[\\p{Nd} .,]{2,}";
const MONEY = new RegExp(
  `(?:(?:PLN|EUR|USD|GBP|zł|€|\\$|£)${S}?${AMOUNT}`
  + `|${AMOUNT}${S}?(?:PLN|EUR|USD|GBP|zł|€|\\$|£|k${WORD_END}))`
  + `(?:${S}?(?:-|–|—|to|do)${S}?${AMOUNT}${S}?(?:PLN|EUR|USD|GBP|zł)?)?`
  + `(?:${S}?(?:/|per${S}|za${S})?${S}?(?:h|hour|godz|month|mies|year|rok|net|brutto|gross)${WORD_END})?`,
  "iu",
);

/** Lines from the description that look like they state pay. */
export function salaryHints(description: string | null | undefined, limit = 6): string[] {
  const hits: string[] = [];
  for (const raw of splitLines(description ?? "")) {
    if (!MONEY.test(raw)) continue;
    const line = strip(raw);
    if (line && !hits.includes(line)) hits.push(firstChars(line, 240));
    if (hits.length >= limit) break;
  }
  return hits;
}

function first(pattern: RegExp, text: string): string | null {
  const m = pattern.exec(text);
  return m ? unescapeHtml(strip(collapseSpaces(m[1] ?? ""))) : null;
}

// --------------------------------------------------------------------------
// search
// --------------------------------------------------------------------------

/**
 * The stable per-job URL.
 *
 * Search cards carry per-request tracking noise (?position=&refId=&trackingId=)
 * and a country host (pl.linkedin.com). Both vary between runs for the same
 * job, so neither can be used as an identity key. onetap enforces one vacancy
 * per link, which makes this canonical form the dedup key for the whole
 * pipeline.
 */
export const canonicalLink = (jobId: string): string => `https://www.linkedin.com/jobs/view/${jobId}`;

/** Pull one page of job cards out of the search HTML. */
export function parseCards(pageHtml: string): Card[] {
  const out: Card[] = [];
  for (const chunk of pageHtml.split(/(?=<div class="base-card)/)) {
    const jobId = /data-entity-urn="urn:li:jobPosting:(\d+)"/.exec(chunk)?.[1];
    if (!jobId) continue;
    out.push({
      job_id: jobId,
      link: canonicalLink(jobId),
      title: first(/class="[^"]*base-search-card__title[^"]*"[^>]*>(.*?)<\/h3>/s, chunk),
      company: first(/class="[^"]*base-search-card__subtitle[^"]*"[^>]*>.*?<a[^>]*>(.*?)<\/a>/s, chunk)
        || first(/class="[^"]*base-search-card__subtitle[^"]*"[^>]*>(.*?)<\/h4>/s, chunk),
      location: first(/class="[^"]*job-search-card__location[^"]*"[^>]*>(.*?)<\/span>/s, chunk),
      posted_at: first(/<time[^>]*datetime="([^"]+)"/s, chunk),
    });
  }
  return out;
}

/** Reconcile --max-pages with the config. null on both sides means no cap. */
function resolvePages(cliCap: number | null, cfgCap: number | null): number | null {
  const caps = [cliCap, cfgCap].filter((c): c is number => Boolean(c));
  return caps.length ? Math.min(...caps) : null;
}

/** application/x-www-form-urlencoded, spaces as `+`. */
function urlencode(params: Record<string, string | number>): string {
  const quote = (value: string | number) => encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replaceAll("%20", "+");
  return Object.entries(params).map(([k, v]) => `${quote(k)}=${quote(v)}`).join("&");
}

type SearchOptions = {
  maxPages?: number | null;
  resume?: Position<Map<string, Card> | Record<string, Card>> | null;
  onPage?: (position: Position) => void;
  stop?: Stop;
};

/**
 * Page through one configured query until it runs dry.
 *
 * maxPages null means "to the end", which is the intended mode: the depth of
 * a result set is not knowable up front, and capping it silently truncates.
 * Measured 2026-09-10, keywords=React geoId=105076658 f_TPR=r1209600: the
 * query holds 68 postings over 9 pages, of which a 3-page cap saw 28. Every
 * page up to the last was full; the end announced itself with a 0-card page.
 *
 * Two stop conditions, because the endpoint has no total count:
 *
 *   an empty page      the real terminator, and definitive.
 *   repeated pages     the sample drifts between requests, so a page can
 *                      re-serve cards already held without the set being
 *                      exhausted. One such page is normal and is pushed
 *                      through; STALL_PAGES in a row means the endpoint is
 *                      out of new results.
 *
 * For an interruptible run: `onPage` is handed {start, stalled, found} after
 * every page — the position to carry on from — and that same record comes back
 * as `resume` to pick an interrupted query up where it stopped. A set `stop`
 * ends the paging early; the caller tells that apart from a finished query by
 * checking it.
 */
async function runSearch(query: Query, options: SearchOptions = {}): Promise<Card[]> {
  const { maxPages = null, resume, onPage, stop } = options;
  const params = Object.fromEntries(Object.entries(query.params).filter(([, v]) => v !== null && v !== ""));
  const found = new Map(resume ? entriesOf(resume.found) : []);
  let stalled = resume?.stalled ?? 0;
  const firstPage = resume ? Math.floor(resume.start / PAGE_SIZE) : 0;
  const limit = maxPages === null ? MAX_PAGES : Math.min(maxPages, MAX_PAGES);
  for (let page = firstPage; page < limit; page++) {
    if (stop?.isSet) break;
    const start = page * PAGE_SIZE;
    if (start > MAX_START) break;
    const pageHtml = await get(`${SEARCH_URL}?${urlencode({ ...params, start })}`);
    if (!pageHtml) break;
    const cards = parseCards(pageHtml);
    if (!cards.length) break;
    let fresh = 0;
    for (const card of cards) {
      if (found.has(card.job_id)) continue;
      found.set(card.job_id, card);
      fresh += 1;
    }
    log(`  [${query.name}] start=${start} cards=${cards.length} new=${fresh} total=${found.size}\n`);
    stalled = fresh === 0 ? stalled + 1 : 0;
    onPage?.({ start: start + PAGE_SIZE, stalled, found });
    if (stalled >= STALL_PAGES) break;
    await io.polite(stop);
  }
  return [...found.values()];
}

const entriesOf = <T,>(source: Map<string, T> | Record<string, T>): [string, T][] =>
  source instanceof Map ? [...source] : Object.entries(source);

// --------------------------------------------------------------------------
// posting detail
// --------------------------------------------------------------------------

/** Pull the full posting out of the jobPosting HTML. */
export function parsePosting(jobId: string, pageHtml: string): Job {
  const markup = /class="[^"]*show-more-less-html__markup[^"]*"[^>]*>(.*?)<\/div>/s.exec(pageHtml)?.[1];
  const description = markup === undefined ? null : stripTags(markup);

  // "Seniority level", "Employment type", "Job function", "Industries"
  const criteria = new Map<string, string>();
  for (const [, block = ""] of pageHtml.matchAll(/<li class="description__job-criteria-item">(.*?)<\/li>/gs)) {
    const key = first(/job-criteria-subheader[^>]*>(.*?)<\/h3>/s, block);
    const value = first(/job-criteria-text[^"]*"[^>]*>(.*?)<\/span>/s, block);
    if (key && value) criteria.set(strip(key.replace(/:+$/, "")), value);
  }

  return {
    job_id: jobId,
    link: canonicalLink(jobId),
    title: first(/class="[^"]*topcard__title[^"]*"[^>]*>(.*?)<\/h[12]>/s, pageHtml)
      || first(/<h2[^>]*class="[^"]*top-card-layout__title[^"]*"[^>]*>(.*?)<\/h2>/s, pageHtml),
    company: first(/class="[^"]*topcard__org-name-link[^"]*"[^>]*>(.*?)<\/a>/s, pageHtml),
    company_link: first(/class="[^"]*topcard__org-name-link[^"]*"[^>]*href="([^"?]+)"/s, pageHtml),
    location: first(/class="[^"]*topcard__flavor--bullet[^"]*"[^>]*>(.*?)<\/span>/s, pageHtml),
    posted_text: first(/class="[^"]*posted-time-ago__text[^"]*"[^>]*>(.*?)<\/span>/s, pageHtml),
    applicants: first(/class="[^"]*num-applicants__caption[^"]*"[^>]*>(.*?)<\/(?:span|figcaption)>/s, pageHtml),
    description,
    criteria,
    seniority: criteria.get("Seniority level") ?? null,
    employment_type: criteria.get("Employment type") ?? null,
    industries: criteria.get("Industries") ?? null,
    // LinkedIn's logged-out view carries a compensation module only rarely (it is
    // absent from every Polish posting sampled), so the salary that matters for
    // Gate 4 nearly always has to come out of the description prose instead.
    salary_text: first(/class="[^"]*compensation__salary[^"]*"[^>]*>(.*?)<\/div>/s, pageHtml),
    salary_hints: salaryHints(description),
    ok: Boolean(description),
  };
}

export async function fetchPosting(jobId: string): Promise<Job> {
  const pageHtml = await get(postingUrl(jobId));
  if (pageHtml === null) {
    return { job_id: jobId, link: canonicalLink(jobId), ok: false, error: "gone (404) — posting removed or closed" };
  }
  const job = parsePosting(jobId, pageHtml);
  if (!job.ok) job.error = "no description block — likely an auth wall or a changed layout";
  return job;
}

// --------------------------------------------------------------------------
// ledger
// --------------------------------------------------------------------------

export function loadLedger(): Ledger {
  dataDir.requireDataDir();
  return existsSync(ledgerPath()) ? readJson<Ledger>(ledgerPath()) : { jobs: {} };
}

function saveLedger(ledger: Ledger): void {
  mkdirSync(join(dataDir.requireDataDir(), "linkedin"), { recursive: true });
  writeJsonAtomic(ledgerPath(), ledger, { sortKeys: true });
}

function loadFilters(): Filters {
  dataDir.requireDataDir();
  if (!existsSync(filtersPath())) exit(`no filters file at ${filtersPath()}`);
  return readJson<Filters>(filtersPath());
}

const WORKPLACE_CODES: Record<string, string> = { ONSITE: "1", REMOTE: "2", HYBRID: "3" };

/**
 * Cross keywords x locations x time windows into concrete queries.
 *
 * LinkedIn has one location box and one workplace toggle, so it cannot
 * express "remote anywhere in Poland OR hybrid/onsite in Warsaw and Gdansk"
 * in a single search. The matrix is how that gets covered: each cell is its
 * own request, and the union of their results is the feed.
 *
 * The guest backend demonstrably ignores the workplace parameter. Sending it
 * would not break anything, but it would produce several identical requests
 * dressed up as different searches — so it is dropped, and the cells that
 * differ only by it are collapsed into one. See the measurements in
 * linkedin/filters.json.
 */
export function expandQueries(filters: Filters): { queries: Query[]; collapsed: number } {
  const defaults = filters.defaults ?? {};
  const times = defaults.timePosted?.length ? defaults.timePosted : [null];
  const sortBy = defaults.sortBy ?? "DD";
  const backend = filters.backend ?? "guest";

  const byRequest = new Map<string, Query>();
  let collapsed = 0;

  for (const loc of filters.locations) {
    for (const keyword of filters.keywords) {
      for (const tpr of times) {
        const params: Record<string, string> = { keywords: keyword, sortBy };
        if (loc.geoId) params.geoId = loc.geoId;
        else if (loc.location) params.location = loc.location;
        else exit(`location group ${quoted(loc.name)} has neither geoId nor location`);
        if (tpr) params.f_TPR = tpr;
        if (backend !== "guest" && loc.workplace?.length) {
          params.f_WT = loc.workplace.map((w) => required(WORKPLACE_CODES, w)).join(",");
        }

        const name = `${loc.name}/${keyword}${tpr && times.length > 1 ? `/${tpr}` : ""}`;
        const key = dumps(params, { sortKeys: true });
        const same = byRequest.get(key);
        if (same) {
          // Same request as an earlier cell — only a dimension this backend
          // ignores differed. Merge the names, fire once.
          same.also_covers.push(name);
          same.expected_workplace = sortedText(new Set([...same.expected_workplace, ...(loc.workplace ?? [])]));
          collapsed += 1;
          continue;
        }
        byRequest.set(key, {
          name,
          params,
          expected_workplace: sortedText(loc.workplace ?? []),
          location_group: loc.name,
          location_label: loc.label ?? loc.name,
          keyword,
          also_covers: [],
          max_pages: loc.maxPages === undefined ? defaults.maxPages ?? null : loc.maxPages,
        });
      }
    }
  }
  return { queries: [...byRequest.values()], collapsed };
}

/** The widest f_TPR filters.json asks for, in seconds; null if any cell has no
 *  window at all (onetap's "ALL"). */
function configWindowSeconds(filters: Filters): number | null {
  const configured = filters.defaults?.timePosted;
  const seconds: number[] = [];
  for (const t of configured?.length ? configured : [null]) {
    const m = /^r(\d+)$/.exec(t ?? "");
    if (!m) return null;
    seconds.push(Number(m[1]));
  }
  return Math.max(...seconds);
}

/** When anything was last judged: the latest `judged_at` in the ledger. */
function lastJudgedAt(ledger: Ledger): DateTime | null {
  let latest: DateTime | null = null;
  for (const record of Object.values(ledger.jobs ?? {})) {
    const parsed = parseIso(record.judged_at || "");
    if (!parsed) continue;
    const t = parsed.offsetSeconds === null ? wallAsUtc(parsed) : parsed;
    if (latest === null || t.us > latest.us) latest = t;
  }
  return latest;
}

/**
 * What was collected so far. A data folder from before collected.json has only the
 * ledger to go by; the first collect writes the file, and from then on a verdict
 * no longer moves the next window.
 */
function loadCollected(ledger: Ledger): Collected {
  if (existsSync(collectedPath())) {
    // Never replaced by a fresh one: that would lose the gaps it holds.
    const saved = readJsonIfValid<Collected>(collectedPath()) ?? exit(`${collectedPath()} is not valid JSON: repair or restore it`);
    return standing(saved, ledger);
  }
  const last = lastJudgedAt(ledger);
  return { through: last ? toIso(last) : null, gaps: [] };
}

const saveCollected = (collected: Collected): void => writeJsonAtomic(collectedPath(), collected);

const isLeftUnjudged = ({ job_ids }: Pending, ledger: Ledger): boolean => job_ids.some((id) => !has(ledger.jobs ?? {}, id));

/**
 * The last run counts only while its postings are judged or can still be. With its
 * snapshot gone (a deleted cache, another machine), its days are not collected.
 */
function standing(saved: Collected, ledger: Ledger): Collected {
  const { pending } = saved;
  return pending && !existsSync(pending.snapshot) && isLeftUnjudged(pending, ledger) ? pending.before : saved;
}

const isBefore = (a: string, b: string): boolean => mustParseIso(a).us < mustParseIso(b).us;
const earlier = (a: string, b: string): string => (isBefore(b, a) ? b : a);
const later = (a: string, b: string): string => (isBefore(a, b) ? b : a);

/** `collected` plus a run over every query that covered `from` (null: everything) to `to`. */
function withRun({ through, gaps }: Collected, from: string | null, to: string): Collected {
  // A run carried on days later with a short window can reach back to a moment after its own start.
  const start = from && earlier(from, to);
  const open = through && isBefore(through, to) ? [...gaps, { from: through, to }] : gaps;
  return {
    through: through ? later(through, to) : to,
    gaps: open.flatMap((gap) => [
      ...(start ? [{ from: gap.from, to: earlier(gap.to, start) }] : []),
      { from: later(gap.from, to), to: gap.to },
    ]).filter((gap) => isBefore(gap.from, gap.to)),
  };
}

/** The dates of a stretch, both included. */
const datesOf = ({ from, to }: Stretch) => ({ from: isoDate(mustParseIso(from)), to: isoDate(plus(mustParseIso(to), -1)) });

/** The dates a window starting at the latest of `starts` leaves out after
 *  `lastRun`, or null when it reaches back far enough. */
function windowGap(lastRun: DateTime | null, starts: (DateTime | null)[]): Gap | null {
  const known = starts.filter((s): s is DateTime => s !== null);
  if (lastRun === null || !known.length) return null;
  const start = known.reduce((a, b) => (b.us > a.us ? b : a));
  if (start.us <= lastRun.us) return null;
  return { from: isoDate(lastRun), to: isoDate(plus(start, -1)), last_run: toIso(lastRun) };
}

const sinceDaysTpr = (days: number) => `r${Math.max(1, roundHalfEven(days * 86400))}`;
const tprSeconds = (tpr: string) => Number(tpr.slice(1));

/**
 * Decide the window a run searches LinkedIn with and the cutoff it
 * filters cards by, once, at the start of the run.
 *
 *   --max-age-days N   f_TPR of N+1 days, cards dated before midnight N days
 *                      ago dropped. The extra day is because f_TPR counts
 *                      seconds back from now and the cutoff counts from
 *                      midnight: without it the boundary day is cut short.
 *   --since-days X     f_TPR of exactly X days (fractional), no cutoff. With
 *                      --max-age-days as well, f_TPR comes from this flag
 *                      and the cutoff from the other.
 *   neither            since the last run: N = whole days since the moment up
 *                      to which every query was collected (`Collected`), or
 *                      since the oldest gap before it that filters.json's
 *                      window still reaches, as --max-age-days N — but never
 *                      wider than that window, and when nothing was collected
 *                      yet that window as configured.
 *
 * A window that starts after the last run carries `gap`: the dates it
 * skips — an explicit one shorter than the time since, or the default capped
 * at the configured window. The run warns and goes on.
 */
function resolveWindow(
  sinceDays: number | null, maxAgeDays: number | null, filters: Filters, { through, gaps }: Collected, now = currentTime(),
): SearchWindow {
  let last = through ? mustParseIso(through) : null;
  const window: SearchWindow = { origin: null, f_TPR: null, cutoff: null, last_run: through, gap: null };
  if (sinceDays === null && maxAgeDays === null) {
    const configured = configWindowSeconds(filters);
    if (last === null) {
      window.origin = "config: nothing was collected yet";
      return window;
    }
    // A gap past the configured window stays reported, but is not worth a full sweep on every run.
    const reach = configured === null ? null : plus(now, -configured * SECOND);
    const start = gaps.filter((gap) => !reach || mustParseIso(gap.to).us > reach.us)
      .map((gap) => gap.from).reduce(earlier, toIso(last));
    last = mustParseIso(start);
    const days = daysBetween(last, now);
    if (configured !== null && (days + 1) * 86400 >= configured) {
      window.origin = `config: ${days} days since the last run is past the configured window`;
      // Capped, the default does not reach back to the last run either.
      window.gap = windowGap(last, [plus(now, -configured * SECOND)]);
      return window;
    }
    window.origin = start === through ? `since the last run (${days} days)`
      : `since the uncollected days from ${isoDate(last)} (${days} days)`;
    window.f_TPR = `r${(days + 1) * 86400}`;
    window.cutoff = toIso(ageCutoff(days, now));
    return window;
  }

  const origins: string[] = [];
  if (sinceDays !== null) {
    window.f_TPR = sinceDaysTpr(sinceDays);
    origins.push(`--since-days ${general(sinceDays)}`);
  }
  if (maxAgeDays !== null) {
    window.f_TPR ??= `r${(maxAgeDays + 1) * 86400}`;
    window.cutoff = toIso(ageCutoff(maxAgeDays, now));
    origins.push(`--max-age-days ${maxAgeDays}`);
  }
  window.origin = origins.join(" ");
  window.gap = explicitGap(window, last, now);
  return window;
}

function explicitGap(window: SearchWindow, last: DateTime | null, now: DateTime): Gap | null {
  return windowGap(last, [
    window.f_TPR ? plus(now, -tprSeconds(window.f_TPR) * SECOND) : null,
    window.cutoff ? mustParseIso(window.cutoff) : null,
  ]);
}

/** The earliest moment a query sent at `now` finds postings from; null when there is no limit. */
function windowStart({ f_TPR, cutoff }: SearchWindow, filters: Filters, now: DateTime): string | null {
  const seconds = f_TPR ? tprSeconds(f_TPR) : configWindowSeconds(filters);
  if (seconds === null) return cutoff;
  const start = toIso(plus(now, -seconds * SECOND));
  return cutoff ? later(start, cutoff) : start;
}

/**
 * Replace each query's f_TPR with the exact window the run settled on.
 *
 * f_TPR takes any r<seconds> value, not just the four constants documented
 * in filters.json (r86400/r604800/r1209600/r2592000) — confirmed live
 * 2026-09-15: f_TPR=r200000 (~2.3 days) returned only cards dated within
 * that window. Narrowing it here cuts the pages and the descriptions at the
 * source; a cutoff applied only after the fact (what --max-age-days used to
 * be) pages through the whole configured window and throws most of it away
 * — 1035 of 1917 cards on 2026-12-12, for a 7-day ask on a 30-day window.
 */
function applyWindow(queries: Query[], window: SearchWindow): void {
  if (!window.f_TPR) return;
  for (const q of queries) q.params.f_TPR = `r${Math.max(1, tprSeconds(window.f_TPR))}`;
}

function describeWindow(window: SearchWindow): string {
  const source = window.f_TPR
    ? `LinkedIn f_TPR=${window.f_TPR} (${general(tprSeconds(window.f_TPR) / 86400)} days)`
    : "LinkedIn window as configured in filters.json";
  const cut = window.cutoff ? `, dropping cards dated before ${window.cutoff.slice(0, 10)}` : "";
  return `window: ${source}${cut} — ${window.origin}`;
}

function warnGap({ gap }: SearchWindow): void {
  if (!gap) return;
  log(`WARNING: the window leaves a gap after the last run (${gap.last_run.slice(0, 16)}): postings dated `
    + `${gap.from} to ${gap.to} are not collected. Going on.\n`);
}

/**
 * Midnight N days ago, not "N*24h ago" — `posted_at` is a date with no
 * time of day, so comparing it against a same-day cutoff that carries the
 * current wall-clock time drops the entire boundary day. Confirmed
 * 2026-09-16: --max-age-days 2 run at 17:18 UTC dropped all 113 postings
 * dated two days back, because midnight (their implicit time) is always
 * before 17:18 on the same calendar day.
 */
const ageCutoff = (maxAgeDays: number, now: DateTime): DateTime => midnight(plus(now, -maxAgeDays * DAY));

function isStale(card: Card, cutoff: DateTime | null): boolean {
  if (cutoff === null || !card.posted_at) return false;
  const posted = parseIso(card.posted_at);
  return posted !== null && wallAsUtc(posted).us < cutoff.us;
}

/**
 * Fold one query's cards into the union of the matrix.
 *
 * A posting found by several cells is one record whose `queries` names them
 * all. It is new only when the ledger has not judged it and it is inside the
 * age window. `tally` counts "already_judged" and "stale" across calls.
 * Returns how many postings this query added to `fresh`.
 */
function absorb(
  query: Query, cards: Card[], seen: Map<string, Card>, fresh: Map<string, Card>,
  known: Ledger["jobs"], cutoff: DateTime | null, tally: Tally,
): number {
  let added = 0;
  for (const card of cards) {
    const id = card.job_id;
    const before = seen.get(id);
    if (before) {
      if (!before.queries?.includes(query.name)) (before.queries ??= []).push(query.name);
      continue;
    }
    card.queries = [query.name];
    card.expected_workplace = query.expected_workplace;
    card.location_group = query.location_group;
    seen.set(id, card);
    if (has(known, id)) tally.already_judged += 1;
    else if (isStale(card, cutoff)) tally.stale += 1;
    else {
      fresh.set(id, card);
      added += 1;
    }
  }
  return added;
}

/** Newest first; postings of one date keep their order. */
const byNewest = (a: { posted_at?: string | null }, b: { posted_at?: string | null }): number =>
  compareText(b.posted_at || "", a.posted_at || "");

// --------------------------------------------------------------------------
// commands
// --------------------------------------------------------------------------

type QueryFilters = Pick<RunFlags, "query" | "location" | "keyword">;

function selectQueries(args: QueryFilters, filters: Filters): { queries: Query[]; collapsed: number } {
  const { queries: all, collapsed } = expandQueries(filters);
  const queries = all.filter((q) =>
    (!args.location || args.location.includes(q.location_group))
    && (!args.keyword || args.keyword.includes(q.keyword))
    && (!args.query || args.query.includes(q.name)));
  if (!queries.length) exit("no queries left after filtering — check --location / --keyword / --query");
  return { queries, collapsed };
}

type SearchArgs = RunFlags & { dry_run: boolean };

async function search(args: SearchArgs): Promise<void> {
  const filters = loadFilters();
  const { queries, collapsed } = selectQueries(args, filters);
  const ledger = loadLedger();
  const window = resolveWindow(args.since_days, args.max_age_days, filters, loadCollected(ledger));
  applyWindow(queries, window);
  log(`${describeWindow(window)}\n`);
  warnGap(window);

  if (args.dry_run) {
    const caps = queries.map((q) => resolvePages(args.max_pages, q.max_pages));
    print(dumps({
      backend: filters.backend ?? "guest",
      queries: queries.length,
      collapsed_as_duplicates: collapsed,
      pages_per_query: caps.some(Boolean)
        ? new Map(queries.map((q, i) => [q.name, caps[i] || "to the end"])) : "to the end",
      window,
      estimated_requests: caps.every(Boolean)
        ? caps.reduce<number>((sum, cap) => sum + (cap ?? 0), 0)
        : "unknown — uncapped queries page until the endpoint runs dry",
      expansion: queries.map((q) => ({
        name: q.name, params: q.params, expected_workplace: q.expected_workplace, also_covers: q.also_covers,
      })),
    }, { indent: 2 }));
    return;
  }

  log(`${queries.length} queries (${collapsed} collapsed as duplicate requests)\n`);
  const seen = new Map<string, Card>();
  const fresh = new Map<string, Card>();
  const tally: Tally = { already_judged: 0, stale: 0 };
  const cutoff = window.cutoff ? mustParseIso(window.cutoff) : null;
  const started = monotonic();
  for (const [i, q] of queries.entries()) {
    const label = `[${i + 1}/${queries.length}] ${q.name}`;
    log(`${label}\n`);
    const cards = await runSearch(q, { maxPages: resolvePages(args.max_pages, q.max_pages) });
    const added = absorb(q, cards, seen, fresh, ledger.jobs, cutoff, tally);
    // No ETA: a query's page count is unknown until it runs dry.
    log(`${label} done: ${cards.length} postings, ${added} new here | so far ${seen.size} seen, `
      + `${fresh.size} new | ${fmtDuration(monotonic() - started)}\n`);
  }

  const perGroup = new Map<string, number>();
  for (const card of fresh.values()) {
    const group = card.location_group ?? "?";
    perGroup.set(group, (perGroup.get(group) ?? 0) + 1);
  }
  print(dumps({
    fetched_at: nowIso(),
    queries_run: queries.length,
    queries_collapsed: collapsed,
    window,
    window_gap: window.gap,
    new_per_location_group: perGroup,
    total_seen: seen.size,
    already_judged: tally.already_judged,
    dropped_as_stale: tally.stale,
    new_count: fresh.size,
    new: [...fresh.values()].sort(byNewest),
  }, { indent: 2 }));
}

/** onetap datePosted -> LinkedIn f_TPR seconds */
const DATE_POSTED = new Map<unknown, string | null>([
  ["LAST_24_HOURS", "r86400"],
  ["LAST_7_DAYS", "r604800"],
  ["LAST_14_DAYS", "r1209600"],
  ["LAST_21_DAYS", "r1814400"],
  ["LAST_MONTH", "r2592000"],
  ["ALL", null],
]);

type OnetapWorkplace = {
  enabled?: boolean | null;
  cities?: { name: string; asciiName?: string | null }[] | null;
  countries?: { name: string }[] | null;
};
type OnetapFilters = {
  keywords?: string[];
  datePosted?: string | null;
  remoteWorkplace?: OnetapWorkplace;
  hybridWorkplace?: OnetapWorkplace;
  onsiteWorkplace?: OnetapWorkplace;
};

/** Each onetap workplace group becomes one location group per place. Groups
 *  for the same place are then merged, because the workplace dimension is
 *  not something the guest backend can act on anyway. */
function placesFrom(source: OnetapFilters, filters: Filters): LocationGroup[] {
  const geo = filters.geo_ids ?? {};
  const geoId = (name: string) => (!name.startsWith("_") && has(geo, name) ? geo[name] : undefined);
  const places = new Map<string, LocationGroup & { workplace: string[] }>();
  const groups = [
    [source.remoteWorkplace, "REMOTE"], [source.hybridWorkplace, "HYBRID"], [source.onsiteWorkplace, "ONSITE"],
  ] as const;
  for (const [group, workplace] of groups) {
    if (!group || !(group.enabled === undefined ? true : group.enabled)) continue;
    const entries = [
      ...(group.cities ?? []).map((c) => ({ name: c.name, ascii: c.asciiName || c.name, isCity: true })),
      ...(group.countries ?? []).map((c) => ({ name: c.name, ascii: c.name, isCity: false })),
    ];
    for (const { name, ascii, isCity } of entries) {
      const slug = stripChars(ascii.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-");
      const key = isCity ? slug : `remote-${slug}`;
      let place = places.get(key);
      if (!place) {
        place = { name: key, label: name + (isCity ? "" : " (remote)"), workplace: [] };
        places.set(key, place);
      }
      if (!place.workplace.includes(workplace)) place.workplace.push(workplace);
      const id = geoId(name) || geoId(ascii);
      if (id) {
        place.geoId = id;
        delete place.location;
      } else if (place.geoId === undefined) {
        // No verified geoId — a plain location string works just as
        // well, it is only less precise about which "Warsaw" is meant.
        place.location = ascii + (isCity && filters.default_country ? `, ${filters.default_country}` : "");
      }
    }
  }
  for (const place of places.values()) place.workplace.sort();
  // remote groups first — they are the widest net
  const rank = (p: { workplace: string[] }) => (p.workplace.includes("REMOTE") ? 0 : 1);
  return [...places.values()].sort((a, b) => rank(a) - rank(b) || compareText(a.name, b.name));
}

/**
 * Rebuild the LinkedIn search from onetap's saved filters.
 *
 * onetap is the source of truth for what the candidate is looking for. This
 * copies the parts LinkedIn can act on — keywords, the three workplace groups
 * with their cities and countries, and the date window — into the local
 * filters file, which is LinkedIn's only notion of a saved search.
 *
 * What cannot cross over: categories (LinkedIn has no equivalent),
 * experienceLevels (its f_E filter is unreliable), and green/red words (they
 * are judgement, and judgement lives in criteria.md). Keywords listed under
 * `exclude_keywords` in the filters file stay out even when onetap has them.
 */
function syncFilters(args: { onetap_filters: string; dry_run: boolean }): void {
  const source = readJson<OnetapFilters>(args.onetap_filters);
  const filters = loadFilters();
  const keywordsBefore = (filters.keywords ?? []).length;
  const locationsBefore = (filters.locations ?? []).map((l) => l.name);

  // Keywords measured as dead weight stay out even though onetap still has
  // them - onetap matches structured data, LinkedIn only full text, and a
  // keyword can earn its place in one and not the other.
  const excluded = new Set(
    Object.keys(filters.exclude_keywords ?? {}).filter((k) => !k.startsWith("_")).map((k) => k.toLowerCase()),
  );
  const dropped: string[] = [];
  if (source.keywords?.length) {
    const unique = [...new Set(source.keywords)];
    filters.keywords = unique.filter((k) => !excluded.has(k.toLowerCase()));
    dropped.push(...unique.filter((k) => excluded.has(k.toLowerCase())));
  }

  const places = placesFrom(source, filters);
  if (places.length) filters.locations = places;

  if (DATE_POSTED.has(source.datePosted)) {
    const tpr = DATE_POSTED.get(source.datePosted);
    filters.defaults ??= {};
    filters.defaults.timePosted = tpr ? [tpr] : [];
  }
  filters.sync = { from: "onetap get_my_filters", at: nowIso(), datePosted: source.datePosted ?? null };

  const { queries, collapsed } = expandQueries(filters);
  const report: Record<string, unknown> = {
    keywords: { before: keywordsBefore, after: filters.keywords.length, value: filters.keywords, excluded: dropped },
    locations: {
      before: locationsBefore,
      after: filters.locations.map((l) => ({ name: l.name, target: l.geoId || l.location, workplace: l.workplace })),
    },
    timePosted: filters.defaults?.timePosted,
    expands_to: queries.length,
    collapsed_as_duplicates: collapsed,
    not_carried_over: [
      "categories — LinkedIn has no equivalent",
      "experienceLevels — its f_E filter is unreliable (see linkedin/filters.json)",
      "greenWords / redWords — that is judgement, and it lives in criteria.md",
    ],
  };
  if (args.dry_run) {
    report.dry_run = true;
  } else {
    writeJsonAtomic(filtersPath(), filters);
    report.written_to = relative(process.cwd(), filtersPath());
  }
  print(dumps(report, { indent: 2 }));
}

/** Copy onto a fetched posting what only its search card knows. posted_at is
 *  the important one: the card gives an ISO date, the posting page only says
 *  "19 hours ago". */
function carryOver(job: Job, card: Card | undefined): Job {
  if (!card) return job;
  if (card.posted_at != null) job.posted_at = card.posted_at;
  if (card.expected_workplace != null) job.expected_workplace = card.expected_workplace;
  if (card.location_group != null) job.location_group = card.location_group;
  if (card.queries != null) job.queries = card.queries;
  return job;
}

const clampWorkers = (workers: number) => Math.max(1, Math.min(workers, MAX_FETCH_WORKERS));

/**
 * Fetch postings in parallel and hand them back in input order.
 *
 * `onJob` is called with each posting as it lands, so a caller can checkpoint
 * it. Once `stop` is set, workers take no new ids; those come back as null.
 */
async function fetchMany(
  ids: string[], cards: Map<string, Card>, workers: number, options: { stop?: Stop; onJob?: (job: Job) => void } = {},
): Promise<(Job | null)[]> {
  const { stop, onJob } = options;
  const results: (Job | null)[] = ids.map(() => null);
  const started = monotonic();
  const failures: unknown[] = [];
  let next = 0;
  let done = 0;
  let unreadable = 0;

  const worker = async (): Promise<void> => {
    while (next < ids.length && !failures.length && !stop?.isSet) {
      const index = next++;
      const id = ids[index] ?? "";
      try {
        const job = carryOver(await fetchPosting(id), cards.get(id));
        done += 1;
        if (!job.ok) unreadable += 1;
        const elapsed = monotonic() - started;
        log(`  [${done}/${ids.length} ${Math.floor((done * 100) / ids.length)}%] ${id} `
          + `${job.ok ? "ok" : "UNREADABLE"} | ${unreadable} unreadable | ${fmtDuration(elapsed)} elapsed, `
          + `eta ${fmtDuration((elapsed / done) * (ids.length - done))}\n`);
        onJob?.(job);
        results[index] = job;
        // Every worker keeps its own pause, so N workers run at about N times
        // the single-worker rate - never a burst.
        await io.polite(stop);
      } catch (error) {
        if (error instanceof NetworkDown && stop) stop.halt("no_network", error.message);
        else failures.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(clampWorkers(workers), ids.length) }, worker));
  if (failures.length) throw failures[0];
  return results;
}

type FetchArgs = { job_ids: string[]; from_search: string | null; limit: number | null; workers: number };

async function fetchCommand(args: FetchArgs): Promise<void> {
  const cards = new Map<string, Card>();
  if (args.from_search) {
    for (const card of readJson<{ new: Card[] }>(args.from_search).new) cards.set(required(card, "job_id"), card);
  }
  let ids = [...new Set([...args.job_ids, ...cards.keys()])];
  if (args.limit) ids = ids.slice(0, args.limit);

  const jobs = await fetchMany(ids, cards, args.workers);
  const ok = jobs.filter((j) => j?.ok).length;
  print(dumps({
    fetched_at: nowIso(),
    requested: ids.length,
    workers: clampWorkers(args.workers),
    ok,
    failed: jobs.length - ok,
    jobs,
  }, { indent: 2 }));
}

/** The postings a run has already fetched, one JSON object per line. */
function loadFetched(path: string): Map<string, Job> {
  const fetched = new Map<string, Job>();
  if (!existsSync(path)) return fetched;
  for (const line of readText(path).split("\n")) {
    if (!strip(line)) continue;
    let job: Job;
    try {
      job = JSON.parse(line) as Job;
    } catch {
      continue; // a line cut short by a hard kill
    }
    fetched.set(required(job, "job_id"), job);
  }
  return fetched;
}

// --------------------------------------------------------------------------
// the collect run: where it lives, whether it runs, how it ended
// --------------------------------------------------------------------------

// One run at a time, all of it in one git-ignored folder of the data repo:
// the snapshot, the checkpoint, the log and status.json. Not the session's
// temp folder — a cleanup there would take an hour of collecting with it.
const COLLECT_DIR = ["cache", "linkedin-collect"];
const SNAPSHOT_NAME = "linkedin.json";
export const LOG_TAIL = 15;

// The flags that define a run. They are saved in status.json when it starts,
// so an interrupted run is carried on by `collect` with no flags at all.
const RUN_FLAGS = ["query", "location", "keyword", "max_age_days", "max_pages", "since_days"] as const;

type StopReason = "stopped" | "no_network";
type Reason = StopReason | "done" | "crashed";

/** How a run ended, as status.json records it. */
const REASONS: Record<string, string> = {
  done: "finished",
  stopped: "stopped by hand",
  no_network: "stopped: no network",
  crashed: "crashed",
} satisfies Record<Reason, string>;
const STOP_EXIT: Record<StopReason, number> = { stopped: 130, no_network: 75 };

const TRIAGE_CMD = "node .claude/skills/job-triage/triage.mts";

const defaultCollectDir = () => dataDir.resolve(...COLLECT_DIR);

export type CollectPaths = {
  out: string; dir: string; state: string; jobs: string; status: string; log: string; default: boolean;
};

/** Every file of one run. With neither flag, all of it in COLLECT_DIR. */
export function collectPaths(out: string | null = null, state: string | null = null): CollectPaths {
  const folder = out === null && state === null ? defaultCollectDir() : state;
  const snapshot = out ?? join(folder ?? "", SNAPSHOT_NAME);
  const dir = folder || `${snapshot}.run`;
  return {
    out: snapshot,
    dir,
    state: join(dir, "state.json"),
    jobs: join(dir, "jobs.jsonl"),
    status: join(dir, "status.json"),
    log: join(dir, "collect.log"),
    default: absolute(dir) === absolute(defaultCollectDir()),
  };
}

/** The flags that point a command at a run outside the default folder. */
const locationFlags = (paths: CollectPaths) => (paths.default ? "" : ` --state ${paths.dir} -o ${paths.out}`);

function readJsonIfValid<T>(path: string): T | null {
  try {
    return readJson<T>(path);
  } catch {
    return null;
  }
}

/** `--since-days` is a fraction of a day, and is written as one even when whole. */
const flagsOnDisk = (flags: Partial<RunFlags>) => ({
  ...flags,
  ...(typeof flags.since_days === "number" ? { since_days: new Float(flags.since_days) } : {}),
});

function writeStatus(path: string, status: Status): void {
  writeJsonAtomic(path, status.flags ? { ...status, flags: flagsOnDisk(status.flags) } : status);
}

const updateStatus = (path: string, fields: Status) =>
  writeStatus(path, { ...readJsonIfValid<Status>(path), ...fields });

function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const runFlags = (args: RunFlags): RunFlags => ({
  query: args.query,
  location: args.location,
  keyword: args.keyword,
  max_age_days: args.max_age_days,
  max_pages: args.max_pages,
  since_days: args.since_days,
});

const isGiven = (value: unknown): boolean => value != null && !(Array.isArray(value) && !value.length);

/** What was asked for, without --since-days: that one may change on resume,
 *  a narrower one cuts a run down. */
const comparableFlags = (flags: Partial<RunFlags>): string =>
  dumps(RUN_FLAGS.filter((k) => k !== "since_days" && isGiven(flags[k])).map((k) => [k, flags[k]]));

function flagArgv(flags: Partial<RunFlags>): string[] {
  return RUN_FLAGS.flatMap((name) => {
    const value = flags[name];
    const option = `--${name.replaceAll("_", "-")}`;
    if (value == null) return [];
    if (Array.isArray(value)) return value.flatMap((item) => [option, item]);
    return [option, name === "since_days" ? general(value) : String(value)];
  });
}

function countLines(path: string): number {
  try {
    return readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

function logTail(path: string): string[] {
  try {
    const lines = readText(path).split("\n");
    if (lines.at(-1) === "") lines.pop();
    return lines.slice(-LOG_TAIL);
  } catch {
    return [];
  }
}

const firstTool = (...names: string[]) => names.find((name) => io.isOnPath(name)) ?? null;

/** The wrapper that keeps the machine awake while the run lasts, or none. */
function sleepGuard(): { cmd: string[]; tool: string | null } {
  const tool = firstTool("caffeinate", "systemd-inhibit");
  if (tool === "caffeinate") return { cmd: ["caffeinate", "-i"], tool };
  if (tool === "systemd-inhibit") {
    return { cmd: ["systemd-inhibit", "--what=sleep:idle", "--who=job-triage", "--why=LinkedIn collect"], tool };
  }
  return { cmd: [], tool: null };
}

/** One desktop notification for the person; nothing, quietly, without a tool. */
function notify(text: string): void {
  const tool = firstTool("osascript", "notify-send");
  if (tool === "osascript") {
    io.runTool(["osascript", "-e", "on run argv",
      "-e", 'display notification (item 1 of argv) with title "job-triage"',
      "-e", "end run", text]);
  } else if (tool === "notify-send") {
    io.runTool(["notify-send", "job-triage", text]);
  }
}

/** Postings in a snapshot the ledger has no verdict for yet. */
function unjudgedIn(snapshot: Partial<Snapshot> | null): number {
  if (!snapshot) return 0;
  const judged = readJsonIfValid<Ledger>(ledgerPath())?.jobs ?? {};
  return (snapshot.jobs ?? []).filter((j) => !has(judged, j.job_id)).length;
}

type NextStep = { do: string; command: string };
type CollectReport = {
  state: string;
  reason: string | null;
  detail: string | null;
  pid: number | null;
  started_at: string | null;
  ended_at: string | null;
  exit_code: number | null;
  elapsed_seconds: number | null;
  eta_seconds: number | null;
  queries_done: number;
  queries_total: number;
  current_query: string | null;
  new_postings: number;
  fetched: number;
  in_snapshot: number;
  unjudged: number;
  window: string | null;
  window_gap: Gap | null;
  uncollected: Stretch[];
  flags: object | null;
  sleep_guard: string | null;
  detached: boolean | null;
  dir: string;
  snapshot: string;
  log: string | null;
  log_tail: string[] | null;
  next: NextStep[];
};

function phaseOf(status: Status | null, state: Partial<State> | null): string {
  if (status === null && state === null) return "none";
  // A checkpoint from before status.json existed.
  if (status === null) return state?.complete ? "done" : "stopped";
  if (!status.ended_at) return pidAlive(status.pid) ? "running" : "vanished";
  return status.reason || "crashed";
}

/** Everything `collect-status` says about the run in `paths`. Reads only. */
function collectReport(paths: CollectPaths, now = currentTime()): CollectReport {
  const savedStatus = readJsonIfValid<Status>(paths.status);
  const savedState = readJsonIfValid<Partial<State>>(paths.state);
  const snapshot = readJsonIfValid<Partial<Snapshot>>(paths.out);
  const phase = phaseOf(savedStatus, savedState);
  const status = savedStatus ?? {};
  const state = savedState ?? {};

  const saved = readJsonIfValid<Collected>(collectedPath());
  const collected = saved && standing(saved, readJsonIfValid<Ledger>(ledgerPath()) ?? { jobs: {} });

  const total = state.fingerprint?.queries?.length ?? 0;
  const done = state.searched?.length ?? 0;
  let elapsed: number | null = null;
  let eta: number | null = null;
  if (status.started_at) {
    const end = status.ended_at ? mustParseIso(status.ended_at) : now;
    elapsed = Math.max(0, Math.trunc((end.us - mustParseIso(status.started_at).us) / SECOND));
    const doneHere = done - (status.queries_done_at_start || 0);
    if (phase === "running" && doneHere > 0 && total) eta = Math.trunc((elapsed / doneHere) * (total - done));
  }

  const report: Omit<CollectReport, "next"> = {
    state: phase,
    reason: REASONS[phase] ?? null,
    detail: status.detail ?? null,
    pid: status.pid ?? null,
    started_at: status.started_at ?? null,
    ended_at: status.ended_at ?? null,
    exit_code: status.exit_code ?? null,
    elapsed_seconds: elapsed,
    eta_seconds: eta,
    queries_done: done,
    queries_total: total,
    current_query: state.current?.name ?? null,
    new_postings: state.new?.length ?? 0,
    fetched: countLines(paths.jobs),
    in_snapshot: snapshot?.jobs?.length ?? 0,
    unjudged: unjudgedIn(snapshot),
    window: state.window ? describeWindow(state.window) : null,
    // Once a run is recorded as collected, a gap it left is one of the uncollected stretches.
    window_gap: state.recorded && collected ? null : state.window?.gap ?? null,
    uncollected: (collected?.gaps ?? []).map(datesOf),
    flags: status.flags ? flagsOnDisk(status.flags) : null,
    sleep_guard: status.sleep_guard ?? null,
    detached: status.detached ?? null,
    dir: paths.dir,
    snapshot: paths.out,
    log: existsSync(paths.log) ? paths.log : null,
    log_tail: phase === "crashed" || phase === "vanished" ? logTail(paths.log) : null,
  };
  return { ...report, next: nextSteps(report, paths) };
}

function nextSteps(report: Omit<CollectReport, "next">, paths: CollectPaths): NextStep[] {
  const where = locationFlags(paths);
  const collectCmd = `${TRIAGE_CMD} collect --source linkedin${where}`;
  const batchCmd = `${TRIAGE_CMD} batch --linkedin${paths.default ? "" : ` ${paths.out}`} -o <batch.json>`;
  if (report.state === "none") return [{ do: "start a run", command: collectCmd }];
  if (report.state === "running") {
    return [
      { do: "check again later", command: `${TRIAGE_CMD} collect-status${where}` },
      { do: "judge what is in so far", command: batchCmd },
      { do: "stop it (it saves and can be carried on)", command: `kill -INT ${report.pid}` },
    ];
  }
  if (report.state === "done") {
    return report.unjudged
      ? [{ do: `judge the ${report.unjudged} collected postings`, command: batchCmd }]
      : [{ do: "everything is judged; start a new run", command: collectCmd }];
  }
  return [
    { do: "carry it on with the flags it started with", command: collectCmd },
    { do: "or throw it away and start over", command: `${collectCmd} --fresh` },
  ];
}

function headline(r: CollectReport): string {
  if (r.state === "running") return `running (pid ${r.pid})`;
  if (r.state === "vanished") {
    return `the process is gone (pid ${r.pid ?? "None"}) — a reboot or kill -9; it never recorded an end`;
  }
  return r.reason || r.state;
}

function formatReport(r: CollectReport): string {
  const duration = (seconds: number | null) => (seconds === null ? "?" : fmtDuration(seconds));
  const lines: string[] = [];
  const gaps = r.uncollected.map(({ from, to }) => `  WARNING: postings dated ${from} to ${to} are not collected`);
  if (r.state === "none") {
    lines.push("LinkedIn collect: no run.");
  } else {
    lines.push(`LinkedIn collect: ${headline(r)}`);
    if (r.detail) lines.push(`  why: ${r.detail}`);
    lines.push(`  queries: ${r.queries_done}/${r.queries_total}`
      + (r.current_query && r.state !== "done" ? `, at ${r.current_query}` : ""));
    lines.push(`  postings: ${r.new_postings} new, ${r.fetched} fetched, ${r.in_snapshot} in the snapshot, `
      + `${r.unjudged} not yet judged`);
    lines.push(`  time: ${duration(r.elapsed_seconds)} elapsed`
      + (r.eta_seconds === null ? "" : `, roughly ${duration(r.eta_seconds)} to go`));
    if (r.window) lines.push(`  ${r.window}`);
    if (r.window_gap) {
      lines.push(`  WARNING: postings dated ${r.window_gap.from} to ${r.window_gap.to} are not collected `
        + "(a gap after the last run)");
    }
    if (r.detached && !r.sleep_guard) {
      lines.push("  no sleep guard (caffeinate / systemd-inhibit not found): the machine may sleep mid-run");
    }
    lines.push(`  snapshot: ${r.snapshot}`);
    if (r.log) lines.push(`  log: ${r.log}`);
    if (r.log_tail?.length) lines.push("  last lines of the log:", ...r.log_tail.map((line) => `    ${line}`));
  }
  lines.push(...gaps, "next:", ...r.next.map((step) => `  ${step.do}: ${step.command}`));
  return lines.join("\n");
}

type CollectArgs = RunFlags & {
  out: string | null;
  state: string | null;
  fresh: boolean;
  foreground: boolean;
  child: boolean;
  workers: number | null;
};

function collectStatus(args: { out: string | null; state: string | null; json: boolean }): void {
  const report = collectReport(collectPaths(args.out, args.state));
  print(args.json ? dumps(report, { indent: 2 }) : formatReport(report));
}

/**
 * Decide what `collect` does with the run already in `paths`.
 *
 * Returns "new" or "resume". A live run is not started twice: its status is
 * printed and the command ends successfully. An interrupted run is carried
 * on with the flags it started with; other flags are refused. A finished
 * run whose postings are not all judged is not thrown away unasked.
 */
function prepareLaunch(args: CollectArgs, paths: CollectPaths): "new" | "resume" {
  const report = collectReport(paths);
  if (report.state === "running") {
    log("A LinkedIn collect is already running; not starting a second one.\n");
    print(formatReport(report));
    exit(0);
  }
  if (args.fresh || report.state === "none") return "new";
  if (report.state === "done") {
    if (report.unjudged) {
      exit(`The last LinkedIn collect finished with ${report.unjudged} postings not yet judged in ${paths.out}. `
        + `Judge them first (${TRIAGE_CMD} batch --linkedin), or pass --fresh to throw them away and start a new run.`);
    }
    return "new";
  }

  // Interrupted: stopped, no network, crashed or vanished.
  const status = readJsonIfValid<Status>(paths.status);
  const saved = status?.flags;
  if (!saved) return "resume"; // an older checkpoint: its fingerprint decides
  const given = runFlags(args);
  const asked = comparableFlags(given);
  if (asked !== comparableFlags({}) && asked !== comparableFlags(saved)) {
    exit(`An interrupted LinkedIn collect is waiting in ${paths.dir}, started with: `
      + `${flagArgv(saved).join(" ") || "no flags"}. Run collect with no flags to carry it on as it is, or pass `
      + "--fresh to throw it away and start this one.");
  }
  for (const name of RUN_FLAGS) {
    if (!isGiven(given[name])) Object.assign(args, { [name]: saved[name] ?? null });
  }
  args.workers ??= status?.workers ?? null;
  return "resume";
}

/**
 * Clear the folder for a new run. The last log is kept once, as .1.
 *
 * A finished run with postings still unjudged leaves no mark: its days count as not
 * collected again, or those postings would be lost with the snapshot. The ledger
 * skips the judged ones.
 */
function discardRun(paths: CollectPaths): void {
  const pending = readJsonIfValid<Collected>(collectedPath())?.pending;
  // Taken back now: the next run may write a snapshot at the same place.
  if (pending?.snapshot === absolute(paths.out) && isLeftUnjudged(pending, loadLedger())) saveCollected(pending.before);
  for (const path of [paths.state, paths.jobs, paths.out, paths.status]) rmSync(path, { force: true });
  if (existsSync(paths.log)) renameSync(paths.log, `${paths.log}.1`);
}

function startRecord(
  args: CollectArgs, paths: CollectPaths, run: { pid: number | null; detached: boolean; guard?: string | null },
): void {
  writeStatus(paths.status, {
    pid: run.pid,
    started_at: nowIso(),
    flags: runFlags(args),
    workers: args.workers,
    detached: run.detached,
    sleep_guard: run.guard ?? null,
    queries_done_at_start: readJsonIfValid<Partial<State>>(paths.state)?.searched?.length ?? 0,
  });
}

/**
 * Collect LinkedIn: search and fetch as one run, detached by default.
 *
 * Without --foreground the run is started as its own process, in its own
 * session, kept awake by caffeinate / systemd-inhibit where there is one:
 * closing the terminal or the Claude session does not end it. The command
 * returns at once; `collect-status` says how it goes. With --foreground the
 * run is this process — for debugging and for the tests.
 */
async function collect(args: CollectArgs): Promise<void> {
  dataDir.requireDataDir();
  const paths = collectPaths(args.out, args.state);
  const mode = args.child ? "resume" : prepareLaunch(args, paths);
  args.workers ??= 1;
  const filters = loadFilters();
  const { queries } = selectQueries(args, filters);
  mkdirSync(paths.dir, { recursive: true });
  if (mode === "new") discardRun(paths);

  if (!args.foreground) {
    launchDetached(args, paths, mode);
    return;
  }
  if (!args.child) startRecord(args, paths, { pid: process.pid, detached: false });
  await runRecorded(args, paths, filters, queries);
}

function launchDetached(args: CollectArgs, paths: CollectPaths, mode: "new" | "resume"): void {
  const guard = sleepGuard();
  const cmd = [...guard.cmd, process.execPath, fileURLToPath(import.meta.url), "collect",
    "--foreground", "--child", "-o", paths.out, "--state", paths.dir, "--workers", String(args.workers),
    ...flagArgv(runFlags(args))];
  startRecord(args, paths, { pid: null, detached: true, guard: guard.tool });
  const pid = io.spawnDetached(cmd, paths.log) ?? null;
  updateStatus(paths.status, { pid });
  const status = `${TRIAGE_CMD} collect-status${locationFlags(paths)}`;
  print(dumps({
    started: mode, pid, sleep_guard: guard.tool, dir: paths.dir, log: paths.log, status,
  }, { indent: 2, ascii: true }));
  log(`LinkedIn collect ${mode === "resume" ? "carried on" : "started"} in the background (pid ${pid}); `
    + "it runs on if this terminal or session closes."
    + (guard.tool ? "" : " No sleep guard found: the machine may sleep mid-run.")
    + `\nStatus: ${status}\n`);
}

/** A second Ctrl-C: the run ends at once, on what the checkpoint holds. */
class Aborted extends Error {
  override name = "Aborted";
}

const SUMMARY_FIELDS = [
  "complete", "queries_done", "queries_total", "total_seen", "already_judged", "dropped_as_stale", "new_count",
  "not_yet_fetched", "judged_since_snapshot", "ok", "failed", "window", "window_gap",
];

/** Run the collect and record how it ended, whatever the ending. */
async function runRecorded(args: CollectArgs, paths: CollectPaths, filters: Filters, queries: Query[]): Promise<void> {
  let result: Snapshot | null = null;
  let reason: Reason = "crashed";
  let detail: string | null = null;
  let code = 1;
  try {
    const ended = await collectRun(args, paths, filters, queries);
    ({ result, reason, detail } = ended);
    code = ended.reason === "done" ? 0 : STOP_EXIT[ended.reason];
  } catch (error) {
    if (error instanceof Aborted) {
      reason = "stopped";
      code = 130;
    } else if (error instanceof Exit) {
      if (error.code === 0) throw error;
      const isNumber = typeof error.code === "number";
      updateStatus(paths.status, {
        ended_at: nowIso(),
        exit_code: isNumber ? Number(error.code) : 1,
        reason: "crashed",
        detail: isNumber ? null : String(error.code),
      });
      throw error;
    } else {
      const failure = error instanceof Error ? error : new Error(String(error));
      log(`${failure.stack ?? failure.message}\n`);
      detail = `${failure.name}: ${failure.message}`;
    }
  }
  updateStatus(paths.status, { ended_at: nowIso(), exit_code: code, reason, detail });
  if (args.child) {
    notify(reason === "done" ? `LinkedIn: collected ${result?.requested} vacancies`
      : `LinkedIn: collect stopped (${REASONS[reason]}), see collect-status`);
  }

  if (result) {
    const summary: Record<string, unknown> = {};
    for (const field of SUMMARY_FIELDS) summary[field] = result[field];
    print(dumps({ ...summary, reason, out: paths.out, checkpoint: paths.dir }, { indent: 2, ascii: true }));
  }
  if (reason !== "done") {
    log(`${REASONS[reason]}${detail ? `: ${detail}` : ""} — ${paths.out} holds what was done. `
      + "Run collect again to carry on.\n");
  }
  if (code) exit(code);
}

/** The checkpoint to carry on from, or a new one when there is none to resume. */
function openState(args: CollectArgs, paths: CollectPaths, queries: Query[]): State {
  // --since-days stays out of the fingerprint on purpose: resuming with a
  // narrower one is how a run already under way is cut down. The default
  // window stays out too — it moves every time a snapshot is judged.
  const fingerprint: Fingerprint = {
    queries: queries.map((q) => q.name), max_age_days: args.max_age_days, max_pages: args.max_pages,
  };
  if (existsSync(paths.state) && !args.fresh) {
    const old = readJson<State>(paths.state);
    // A complete one is a run that finished; this is a new one.
    if (!old.complete) {
      if (dumps(old.fingerprint, { sortKeys: true }) !== dumps(fingerprint, { sortKeys: true })) {
        exit(`${paths.dir} holds an unfinished run with different queries or flags. Run collect with no flags to `
          + "carry it on, or pass --fresh to discard it.");
      }
      return old;
    }
  }
  mkdirSync(paths.dir, { recursive: true });
  for (const path of [paths.state, paths.jobs]) rmSync(path, { force: true });
  return {
    fingerprint, started_at: nowIso(), complete: false, searched: [], current: null, seen: {}, new: [],
    tally: { already_judged: 0, stale: 0 },
  };
}

/**
 * The window is settled once, when the run starts, and kept in the
 * checkpoint: a resumed run collects what it set out to, however much has
 * been judged since. A narrower --since-days on resume is the one change
 * taken — the queries still to run use it, the finished ones stand.
 */
function settleWindow(saved: SearchWindow | undefined, args: CollectArgs, filters: Filters): SearchWindow {
  if (!saved) return resolveWindow(args.since_days, args.max_age_days, filters, loadCollected(loadLedger()));
  if (args.since_days === null) return saved;
  const tpr = sinceDaysTpr(args.since_days);
  if (tpr === saved.f_TPR) return saved;
  // The query cut off mid-way carries on from its page in the new
  // window. Results come newest first (sortBy=DD), so the pages
  // already read are the newest ones and fall inside a narrower
  // window too; starting over would spend them again.
  const window = {
    ...saved,
    f_TPR: tpr,
    origin: `--since-days ${general(args.since_days)} on resume (started as ${saved.origin})`,
  };
  window.gap = explicitGap(window, window.last_run ? mustParseIso(window.last_run) : null, currentTime());
  return window;
}

/**
 * Search and fetch as one run that can be stopped at any point.
 *
 * A full sweep is thousands of requests and most of an hour, so it has to
 * survive being stopped part-way without losing what it has done:
 *
 *   interleaved   each query's new postings are fetched as soon as that query
 *                 is searched, so a stopped run already holds complete,
 *                 judgeable records for every query it finished — not a pile
 *                 of search cards with no descriptions.
 *   checkpointed  state.json is rewritten after every search page and
 *                 jobs.jsonl gains a line per description, so even a hard
 *                 kill loses at most the request in flight. The snapshot is
 *                 rewritten after every query: it is a valid file to batch
 *                 and judge at any moment.
 *   stoppable     Ctrl-C or SIGTERM finishes the requests in flight, writes
 *                 the snapshot with "complete": false and ends "stopped". A
 *                 second Ctrl-C aborts at once; the checkpoint still holds. A
 *                 network gone longer than NETWORK_WAIT_LIMIT ends the same
 *                 way, as "no_network".
 *   resumable     `collect` again carries on from the checkpoint — finished
 *                 queries are not searched again, fetched postings are not
 *                 fetched again. --fresh discards it.
 *
 * Postings judged into the ledger while the run was stopped are left out of
 * the snapshot when it resumes, so a snapshot judged early is not judged twice.
 */
async function collectRun(
  args: CollectArgs, paths: CollectPaths, filters: Filters, queries: Query[],
): Promise<{ result: Snapshot; reason: "done" | StopReason; detail: string | null }> {
  const state = openState(args, paths, queries);
  const window = settleWindow(state.window, args, filters);
  state.window = window;
  if (state.reaches_back_to === undefined) {
    state.reaches_back_to = windowStart(window, filters, mustParseIso(state.started_at));
  }
  if (!existsSync(collectedPath())) saveCollected(loadCollected(loadLedger()));
  applyWindow(queries, window);
  log(`${describeWindow(window)}\n`);
  warnGap(window);
  const fetched = loadFetched(paths.jobs);
  if (state.searched.length || state.current || fetched.size) {
    log(`resuming ${paths.dir}: ${state.searched.length}/${queries.length} queries searched, `
      + `${fetched.size} postings already fetched\n`);
  }

  const stop = new Stop();
  const { promise: aborted, reject: abort } = Promise.withResolvers<never>();
  aborted.catch(() => {});
  const onSignal = () => {
    if (stop.isSet) {
      abort(new Aborted());
      return;
    }
    stop.halt("stopped");
    log("\nstopping: finishing the requests in flight, then saving. Press Ctrl-C again to abort at once.\n");
  };
  io.onSignal("SIGINT", onSignal);
  io.onSignal("SIGTERM", onSignal);

  const seen = new Map(entriesOf(state.seen));
  state.seen = seen;
  const fresh = new Map(state.new.map((id): [string, Card] => {
    const card = seen.get(id);
    if (!card) throw new Error(`${paths.state} lists ${id} as new but holds no card for it`);
    return [id, card];
  }));
  const known = loadLedger().jobs;
  const cutoff = window.cutoff ? mustParseIso(window.cutoff) : null;
  const jobsFile = openSync(paths.jobs, "a");
  const started = monotonic();
  let isOpen = true;

  const saveState = () => {
    state.new = [...fresh.keys()];
    writeJsonAtomic(paths.state, state);
  };

  const writeOutput = (): Snapshot => {
    // The ledger is re-read: whatever was judged off an earlier snapshot of
    // this run is not handed out a second time.
    const judged = loadLedger().jobs;
    const jobs: Job[] = [];
    let judgedSince = 0;
    for (const [id, card] of fresh) {
      const job = fetched.get(id);
      if (!job) continue;
      if (has(judged, id)) judgedSince += 1;
      else jobs.push(carryOver({ ...job }, card));
    }
    jobs.sort(byNewest);
    const ok = jobs.filter((j) => j.ok).length;
    const result: Snapshot = {
      fetched_at: nowIso(),
      complete: state.complete,
      queries_done: state.searched.length,
      queries_total: queries.length,
      window,
      window_gap: window.gap,
      queries_pending: queries.map((q) => q.name).filter((name) => !state.searched.includes(name)),
      total_seen: seen.size,
      already_judged: state.tally.already_judged,
      dropped_as_stale: state.tally.stale,
      new_count: fresh.size,
      not_yet_fetched: [...fresh.keys()].filter((id) => !fetched.has(id)).length,
      judged_since_snapshot: judgedSince,
      requested: jobs.length,
      ok,
      failed: jobs.length - ok,
      jobs,
    };
    writeJsonAtomic(paths.out, result);
    return result;
  };

  const onJob = (job: Job) => {
    if (!isOpen) return; // a request that landed after the run was aborted
    fetched.set(job.job_id, job);
    writeSync(jobsFile, `${dumps(job)}\n`);
    // One query can bring hundreds of new postings; keep the snapshot
    // current inside the fetch too, not only between queries.
    if (fetched.size % SNAPSHOT_EVERY === 0) writeOutput();
  };

  const fetchPending = async () => {
    const pending = [...fresh.keys()].filter((id) => !fetched.has(id));
    if (!pending.length || stop.isSet) return;
    log(`  fetching ${pending.length} description(s)\n`);
    await fetchMany(pending, fresh, args.workers ?? 1, { stop, onJob });
  };

  const sweep = async () => {
    // A run stopped during a fetch picks that up before searching further.
    await fetchPending();
    for (const [i, q] of queries.entries()) {
      if (stop.isSet) return;
      if (state.searched.includes(q.name)) continue;
      const label = `[${i + 1}/${queries.length}] ${q.name}`;
      const resume = state.current?.name === q.name ? state.current : null;
      log(resume ? `${label} (resuming at start=${resume.start})\n` : `${label}\n`);

      // LinkedIn counts the window back from each request, so a query sent days after the
      // run started does not reach as far back as the first ones did.
      const reach = windowStart(window, filters, currentTime());
      if (reach) state.reaches_back_to = state.reaches_back_to ? later(state.reaches_back_to, reach) : reach;
      let cards: Card[] = [];
      try {
        cards = await runSearch(q, {
          maxPages: resolvePages(args.max_pages, q.max_pages),
          resume,
          stop,
          onPage: (position) => {
            if (!isOpen) return;
            state.current = { name: q.name, ...position };
            saveState();
          },
        });
      } catch (error) {
        if (!(error instanceof NetworkDown)) throw error;
        stop.halt("no_network", error.message);
      }
      if (stop.isSet) return; // state.current already holds the position
      const added = absorb(q, cards, seen, fresh, known, cutoff, state.tally);
      state.searched.push(q.name);
      state.current = null;
      saveState();

      await fetchPending();
      if (!isOpen) return;
      const result = writeOutput();
      log(`${label} done: ${cards.length} postings, ${added} new | so far ${seen.size} seen, ${fresh.size} new, `
        + `${fresh.size - result.not_yet_fetched} fetched | ${fmtDuration(monotonic() - started)} | `
        + `snapshot -> ${paths.out}\n`);
    }
    await fetchPending();
    if (!stop.isSet && [...fresh.keys()].every((id) => fetched.has(id))) state.complete = true;
  };

  let result: Snapshot;
  try {
    await Promise.race([sweep(), aborted]);
  } finally {
    isOpen = false;
    closeSync(jobsFile);
    saveState();
    result = writeOutput();
  }
  if (result.complete) {
    const isWhole = !args.query && !args.location && !args.keyword && !args.max_pages;
    if (isWhole && !seen.size) {
      log("WARNING: every search came back empty, so its days do not count as collected. Check the session and the filters.\n");
    } else if (isWhole) {
      const { pending: _, ...before } = loadCollected(loadLedger());
      const after = withRun(before, state.reaches_back_to ?? null, state.started_at);
      const ids = result.jobs.map((j) => j.job_id);
      saveCollected(ids.length ? { ...after, pending: { snapshot: absolute(paths.out), job_ids: ids, before } } : after);
      state.recorded = true;
      saveState();
    }
    return { result, reason: "done", detail: null };
  }
  return { result, reason: stop.reason ?? "stopped", detail: stop.detail };
}

type Verdict = Partial<LedgerRecord>;

/** Write verdicts into the ledger so the next search skips them. */
function record(args: { json_file: string | null }): void {
  const payload = readJson<Verdict[] | { verdicts?: Verdict[] }>(args.json_file || 0);
  const entries = Array.isArray(payload) ? payload : payload.verdicts ?? [];
  const ledger = loadLedger();
  const now = nowIso();
  let added = 0;
  let updated = 0;
  for (const entry of entries) {
    const id = String(required(entry, "job_id"));
    if (has(ledger.jobs, id)) updated += 1;
    else added += 1;
    ledger.jobs[id] = {
      job_id: id,
      link: canonicalLink(id),
      title: entry.title ?? null,
      company: entry.company ?? null,
      verdict: required(entry, "verdict"), // SAVED | NOT_INTERESTED | UNREADABLE
      reason: entry.reason ?? null, // the gate and the line that decided it
      onetap_vacancy_id: entry.onetap_vacancy_id ?? null,
      linkedin_action: entry.linkedin_action ?? null, // save | dismiss | null
      judged_at: entry.judged_at === undefined ? now : entry.judged_at,
    };
  }
  saveLedger(ledger);
  const total = Object.keys(ledger.jobs).length;
  log(`ledger: +${added} new, ${updated} updated, ${total} total\n`);
  print(dumps({ added, updated, total }, { indent: 2 }));
}

function ledgerSummary(args: { saved: boolean }): void {
  const ledger = loadLedger();
  const jobs = Object.values(ledger.jobs);
  if (args.saved) {
    print(dumps(jobs.filter((j) => j.verdict === "SAVED"), { indent: 2 }));
    return;
  }
  const counts = new Map<string, number>();
  for (const { verdict = "?" } of jobs) counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
  const collected = loadCollected(ledger);
  const lastJudged = lastJudgedAt(ledger);
  print(dumps({
    total: jobs.length,
    by_verdict: counts,
    last_judged_at: lastJudged ? toIso(lastJudged) : null,
    collected_through: collected.through,
    uncollected: collected.gaps.map(datesOf),
    default_window: resolveWindow(null, null, loadFilters(), collected),
  }, { indent: 2, ascii: true }));
}

/** The candidate does not want the uncollected days: stop reporting and searching them. */
function dismissGaps(): void {
  const collected = loadCollected(loadLedger());
  const { pending } = collected;
  saveCollected({
    ...collected, gaps: [], ...(pending ? { pending: { ...pending, before: { ...pending.before, gaps: [] } } } : {}),
  });
  print(dumps({ dismissed: collected.gaps.map(datesOf) }, { indent: 2 }));
}

const SELECTION: Option[] = [
  { flags: ["--query"], kind: "append", help: "run only this expanded cell (repeatable)" },
  { flags: ["--location"], kind: "append", help: "run only this location group (repeatable)" },
  { flags: ["--keyword"], kind: "append", help: "run only this keyword (repeatable)" },
];
const RUN_PLACE: Option[] = [
  { flags: ["-o", "--out"], help: "as given to collect" },
  { flags: ["--state"], help: "as given to collect" },
];

export const program: Program = {
  name: "linkedin.mts",
  doc: DOC,
  commands: [
    command<SearchArgs>({
      name: "search",
      help: "run the filter matrix, list unjudged jobs",
      options: [
        ...SELECTION,
        { flags: ["--dry-run"], kind: "switch", help: "print the expansion without calling LinkedIn" },
        {
          flags: ["--max-pages"], type: "int",
          help: "cap pages per query (10 jobs each). Default is uncapped: each query pages until the endpoint runs dry. "
            + "Use this to sample cheaply, not to shorten a real run — a cap silently truncates (measured: a 3-page cap "
            + "saw 28 of 402 postings)",
        },
        {
          flags: ["--max-age-days"], type: "int",
          help: "search LinkedIn's last N+1 days (f_TPR) and drop cards dated before midnight N days ago. Default: since "
            + "the last run over every query (linkedin/collected.json), capped at filters.json's window; the configured "
            + "window when nothing was collected yet",
        },
        {
          flags: ["--since-days"], type: "float",
          help: "search exactly this window at the source (fractional days ok, e.g. 'since Saturday 14:00'), no date "
            + "cutoff. With --max-age-days as well, f_TPR comes from this one and the cutoff from that one",
        },
      ],
      run: search,
    }),
    command<CollectArgs>({
      name: "collect",
      help: "search + fetch as one interruptible, resumable run, detached from this terminal by default",
      options: [
        {
          flags: ["-o", "--out"],
          help: "the fetched postings; rewritten after every query, so it is always a usable snapshot "
            + `(default: data/${COLLECT_DIR.join("/")}/${SNAPSHOT_NAME})`,
        },
        {
          flags: ["--state"],
          help: "the run's folder: checkpoint, status.json, log "
            + `(default: data/${COLLECT_DIR.join("/")}/, or <out>.run with -o)`,
        },
        {
          flags: ["--fresh"], kind: "switch",
          help: "throw away the run there is — interrupted, or finished and not yet judged — and start a new one",
        },
        { flags: ["--foreground"], kind: "switch", help: "run in this process instead of detached — for debugging" },
        { flags: ["--child"], kind: "switch", hidden: true },
        ...SELECTION,
        { flags: ["--max-pages"], type: "int", help: "cap pages per query — for sampling only, see `search --help`" },
        {
          flags: ["--max-age-days"], type: "int",
          help: "search the last N+1 days, drop cards dated before N days ago; default since the last run — see "
            + "`search --help`",
        },
        {
          flags: ["--since-days"], type: "float",
          help: "exact window at the source — see `search --help`. A narrower one on resume cuts down a run under way: "
            + "finished queries and fetched descriptions are kept",
        },
        {
          flags: ["--workers"], type: "int",
          help: `parallel description fetches, capped at ${MAX_FETCH_WORKERS} (default 1, or what an interrupted run `
            + "started with)",
        },
      ],
      run: collect,
    }),
    command<{ out: string | null; state: string | null; json: boolean }>({
      name: "collect-status",
      help: "is a collect running, how far it got, how it ended, what to run next",
      options: [...RUN_PLACE, { flags: ["--json"], kind: "switch", help: "the same, as JSON" }],
      run: collectStatus,
    }),
    command<FetchArgs>({
      name: "fetch",
      help: "fetch full postings",
      positionals: [{ name: "job_ids", count: "any" }],
      options: [
        { flags: ["--from-search"], help: "read job ids from a search output file" },
        { flags: ["--limit"], type: "int" },
        {
          flags: ["--workers"], type: "int", default: 1,
          help: `parallel fetches, capped at ${MAX_FETCH_WORKERS} (default 1)`,
        },
      ],
      run: fetchCommand,
    }),
    command<{ json_file: string | null }>({
      name: "record",
      help: "write verdicts to the ledger",
      positionals: [{ name: "json_file", count: "optional", help: "verdicts file (default: stdin)" }],
      run: record,
    }),
    command<{ onetap_filters: string; dry_run: boolean }>({
      name: "sync-filters",
      help: "rebuild the search from onetap's saved filters",
      positionals: [{ name: "onetap_filters", count: "one", help: "a saved get_my_filters response" }],
      options: [{ flags: ["--dry-run"], kind: "switch", help: "show the diff without writing" }],
      run: syncFilters,
    }),
    command({
      name: "dismiss-gaps",
      help: "forget the days no run collected, when the candidate does not want them",
      run: dismissGaps,
    }),
    command<{ saved: boolean }>({
      name: "ledger",
      help: "summarise the ledger",
      options: [{ flags: ["--saved"], kind: "switch", help: "print the SAVED records" }],
      run: ledgerSummary,
    }),
  ],
};

export const main = (argv: string[]): Promise<void> => runProgram(program, argv);

runIfMain(import.meta.url, main);
