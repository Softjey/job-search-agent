import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as absolute } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import * as dataDir from "../../../lib/data-dir.mts";
import { command, exit, log, print, runIfMain, runProgram, type Program } from "../../../lib/cli.mts";
import { localDate, nowIso } from "../../../lib/dates.mts";
import { dumps, readJson, readText, required } from "../../../lib/json.mts";
import {
  SPACE, WORD, WORD_END, WORD_START, charLength, compareText, firstChars, quoted, shown, sortedText, strip, stripChars,
} from "../../../lib/text.mts";
import * as linkedin from "../../../lib/linkedin.mts";

const DOC = `Gather vacancies from every source into one batch, and route the verdicts back.

The judgement lives in criteria.md and is the same whatever the source. What
differs is the shape the vacancies arrive in and the call that records the
verdict. This script absorbs both differences so a triage run is always:

    collect -> batch -> read and judge -> check applications -> route -> write

Sources
  onetap    a search_vacancies response, saved to a file by the agent
  linkedin  the snapshot of lib/linkedin.mts collect (or fetch)

Subcommands
  collect run a source's own fetcher (LinkedIn), detached by default
  collect-status
          where the LinkedIn collect stands and what to run next
  batch   normalise every source into one list of records to judge
  route   split a verdicts file into the calls each source needs
  chunk   split a batch into files for parallel judges
  merge   merge the judges' verdict files and check them

Duplicates are NOT resolved here. A posting that arrives from two sources is
judged twice and caught afterwards by the applications-check skill, which asks
onetap whether the job is already in the pipeline. That check sees the whole
application history, not just the postings in front of it, so it also catches
a vacancy re-listed weeks after it was first judged.

A LinkedIn verdict lands in three places, not one: the job is saved or
dismissed on LinkedIn itself, a save additionally becomes an onetap custom
vacancy, and either way the ledger records it so the next run skips it.

Adding a source means teaching \`normalise*\` one more input shape and \`route\`
one more destination. Nothing else changes.`;

const HERE = dirname(fileURLToPath(import.meta.url));
const LINKEDIN = join(HERE, "..", "..", "..", "lib", "linkedin.mts");
const LINKEDIN_ACTIONS = join(HERE, "sources", "linkedin-actions.mts");

/** `batch --linkedin` with no path: the snapshot of the last collect. */
const LAST_COLLECT = "<last collect>";

/** Every source a ref can name. `route` dispatches on the prefix of each ref. */
export const SOURCES = ["linkedin", "onetap"] as const;
type Source = (typeof SOURCES)[number];

/** A ref is `<source>:<id>`, and the id may hold a colon of its own. */
function splitRef(ref: string): [source: string, id: string] {
  const at = ref.indexOf(":");
  if (at < 0) throw new Error(`a ref must be <source>:<id>, got ${quoted(ref)}`);
  return [ref.slice(0, at), ref.slice(at + 1)];
}

/** The other scripts this one runs, in one place so the tests can replace it. */
export const io = {
  runScript(script: string, args: string[], input: string): { code: number | null; out: string; err: string } {
    const { status, stdout, stderr, error } = spawnSync(process.execPath, [script, ...args], {
      input, encoding: "utf8", maxBuffer: Infinity,
    });
    if (error) throw error;
    return { code: status, out: stdout, err: stderr };
  },
};

// --------------------------------------------------------------------------
// records
// --------------------------------------------------------------------------

type Salary = Partial<Record<"min" | "max" | "currency" | "period", unknown>>;

type OnetapVacancy = {
  id: string;
  title?: string | null;
  companyName?: string | null;
  cities?: { name: string }[] | null;
  workplaceType?: string[] | null;
  experienceLevels?: string[] | null;
  employmentTypes?: string[] | null;
  publishedAt?: string | null;
  salary?: Salary | null;
  keywords?: string[] | null;
  descriptionText?: string | null;
  link?: string | null;
  applyTarget?: { url?: string | null; kind?: string | null } | null;
  status?: string | null;
  source?: { sitemapJobPostingIndexingSourceData?: { name?: string } | null } | null;
};
type OnetapPage = OnetapVacancy[] | { vacancies?: OnetapVacancy[]; nextCursor?: string | null };
type LinkedinSnapshot = linkedin.Job[] | { jobs: linkedin.Job[] };

/** One vacancy as the judge reads it, whatever source it came from. */
export type Item = {
  ref: string;
  source: Source;
  source_id: string;
  title?: string | null;
  company?: string | null;
  location?: string | null;
  workplace?: string[] | null;
  expected_workplace?: string[] | null;
  location_group?: string | null;
  found_by?: string[] | null;
  experience?: string[] | null;
  employment?: string[] | null;
  seniority_tag?: string | null;
  employment_tag?: string | null;
  published_at?: string | null;
  salary?: Salary | null;
  salary_hints?: string[];
  keywords?: string[];
  description?: string | null;
  link?: string | null;
  apply_url?: string | null;
  apply_kind?: string | null;
  status?: string | null;
  board?: string | null;
  unreadable?: string | null;
  duplicates_disagree_on?: unknown;
};

type GatewaySkip = {
  ref: string; title: string | null | undefined; company: string | null | undefined;
  host: string; gateway: string; reason: string;
};
type Batch = { items?: Item[]; duplicates?: Item[]; gateway_skipped?: GatewaySkip[] | null };

type Verdict = {
  ref: string;
  verdict?: string | null;
  reason?: string | null;
  question?: string | null;
  title?: string | null;
  company?: string | null;
  onetap_vacancy_id?: string | null;
  [field: string]: unknown;
};

// --------------------------------------------------------------------------
// gateways: apply hosts that are skipped before anything is judged
// --------------------------------------------------------------------------

type Gateway = { host: string; action: "skip"; reason: string };

const isGateway = (row: unknown): row is Gateway => {
  const { host, action, reason } = (row ?? {}) as Partial<Gateway>;
  return Boolean(host && action === "skip" && reason);
};

const withoutWww = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** The list in gateways.json, validated. A broken file stops the run:
 *  a silent empty list would let a paywalled host through unnoticed. */
export function loadGateways(path = join(HERE, "gateways.json")): Gateway[] {
  let rows: unknown;
  try {
    rows = readJson(path);
  } catch (error) {
    exit(`cannot read ${path}: ${error instanceof Error ? error.message : error}`);
  }
  if (!Array.isArray(rows)) exit(`${path}: expected a list of {host, action, reason}`);
  return rows.map((row: unknown) => {
    if (!isGateway(row)) exit(`${path}: every entry needs host, action 'skip' and reason: ${quoted(row)}`);
    return { ...row, host: withoutWww(row.host) };
  });
}

/** Bare lowercase hostname of a URL: no scheme, port, path or leading www.
 *  null when there is no usable host. */
export function hostOf(url: unknown): string | null {
  if (typeof url !== "string" || !strip(url)) return null;
  const text = strip(url).replace(/[\t\r\n]/g, "");
  const authority = /^(?:[a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)/i.exec(text.includes("//") ? text : `//${text}`)?.[1];
  const address = authority?.slice(authority.lastIndexOf("@") + 1) ?? "";
  if (address.includes("[") || address.includes("]")) return /^\[([^[\]]+)\](?::|$)/.exec(address)?.[1]?.toLowerCase() ?? null;
  const host = address.split(":")[0];
  return host ? withoutWww(host) : null;
}

/** The gateways.json entry matching the host a record applies on, else null.
 *  A subdomain (de.example.com) matches its parent (example.com). */
export function gatewayFor(
  record: { apply_url?: string | null }, gateways: Gateway[],
): (Gateway & { matchedHost: string }) | null {
  const host = hostOf(record.apply_url);
  const match = host ? gateways.find((g) => host === g.host || host.endsWith(`.${g.host}`)) : undefined;
  return host && match ? { ...match, matchedHost: host } : null;
}

// --------------------------------------------------------------------------
// normalising
// --------------------------------------------------------------------------

const orNull = <T,>(list: T[] | null | undefined): T[] | null => (list?.length ? list : null);

/** A search_vacancies response -> unified records. */
export function normaliseOnetap(payload: OnetapPage): Item[] {
  const rows = Array.isArray(payload) ? payload : required(payload, "vacancies");
  return rows.map((v) => {
    const id = required(v, "id");
    const { salary } = v;
    return {
      ref: `onetap:${id}`,
      source: "onetap",
      source_id: id,
      title: v.title,
      company: v.companyName,
      location: (v.cities ?? []).map((c) => c.name).join(", ") || null,
      workplace: orNull(v.workplaceType),
      experience: orNull(v.experienceLevels),
      employment: orNull(v.employmentTypes),
      published_at: v.publishedAt,
      salary: salary && Object.keys(salary).length
        ? { min: salary.min, max: salary.max, currency: salary.currency, period: salary.period } : null,
      salary_hints: [],
      keywords: v.keywords ?? [],
      description: v.descriptionText,
      // The onetap page, per the link policy — this is what the user is shown.
      link: v.link,
      // Where the application is really submitted (MCP `applyTarget`). Used to
      // skip gateways and to navigate — never shown to the user. Absent in
      // older MCP responses, in which case nothing is filtered.
      apply_url: v.applyTarget?.url,
      apply_kind: v.applyTarget?.kind,
      status: v.status,
      board: v.source?.sitemapJobPostingIndexingSourceData?.name,
    };
  });
}

/** A lib/linkedin.mts fetch response -> unified records. */
export function normaliseLinkedin(payload: LinkedinSnapshot): Item[] {
  const rows = Array.isArray(payload) ? payload : required(payload, "jobs");
  return rows.map((j) => {
    const id = required(j, "job_id");
    if (!j.ok) {
      // Keep it visible rather than dropping it silently — an unreadable
      // posting still needs a verdict so it stops coming back.
      return {
        ref: `linkedin:${id}`,
        source: "linkedin",
        source_id: id,
        title: j.title,
        company: j.company,
        link: j.link,
        unreadable: j.error === undefined ? "could not be read" : j.error,
        description: null,
        status: null,
        salary: null,
        salary_hints: [],
        keywords: [],
        location: null,
        workplace: null,
        experience: null,
        employment: null,
        published_at: null,
        board: "LinkedIn",
      };
    }
    return {
      ref: `linkedin:${id}`,
      source: "linkedin",
      source_id: id,
      title: j.title,
      company: j.company,
      location: j.location,
      // LinkedIn tags workplace and seniority unreliably, so they are
      // carried as raw hints and the description decides. See SKILL.md.
      workplace: null,
      // Which onetap workplace group the query was aiming at. Declared
      // intent, not something LinkedIn confirmed — the guest backend
      // ignores its own workplace filter entirely.
      expected_workplace: j.expected_workplace,
      location_group: j.location_group,
      found_by: j.queries,
      experience: null,
      employment: null,
      seniority_tag: j.seniority,
      employment_tag: j.employment_type,
      published_at: j.posted_at || j.posted_text,
      salary: null,
      salary_hints: j.salary_hints ?? [],
      keywords: [],
      description: j.description,
      link: j.link,
      status: null,
      board: "LinkedIn",
    };
  });
}

// --------------------------------------------------------------------------
// batch
// --------------------------------------------------------------------------

/**
 * One `--onetap` argument -> the cursor that fetched the page, and its path.
 *
 * The first page was fetched with no cursor and is passed bare; every later
 * one is `<cursor>=<path>`. A cursor is base64 and may end in up to two `=`
 * of padding, so the separator is the `=` after that padding, not the first
 * one. A path may contain `=` itself: an argument that names an existing file
 * is always a bare path, and everything after the separator is the path.
 */
export function onetapPageArg(arg: string): { cursor: string | null; path: string } {
  const [, cursor, path] = existsSync(arg) ? [] : /^([^=]+={0,2})=([^\n]+)/.exec(arg) ?? [];
  return cursor && path ? { cursor, path } : { cursor: null, path: arg };
}

type SavedPage = { cursor: string | null; path: string; payload: OnetapPage };

/**
 * Refuse unless the pages link into one chain, first page to last.
 *
 * A saved response names only the next cursor, and a cursor does not say which
 * page precedes it, so the cursor each page was fetched with is the only way
 * to see that none is missing.
 */
function checkOnetapChain(pages: SavedPage[]): void {
  const byCursor = new Map<string | null, { path: string; next: string | null }>();
  for (const { cursor, path, payload } of pages) {
    const other = byCursor.get(cursor)?.path;
    if (other !== undefined) {
      exit(cursor === null
        ? `${other} and ${path} were both passed bare, and only the first page is. Pass every later page with the `
          + "cursor that fetched it: batch --onetap page1.txt '<cursor>=page2.txt' '<cursor>=page3.txt'"
        : `${other} and ${path} are different responses for the same cursor ${cursor}: pass only one of them`);
    }
    byCursor.set(cursor, { path, next: Array.isArray(payload) ? null : payload.nextCursor || null });
  }

  const produced = new Set([...byCursor.values()].map((page) => page.next));
  const gaps: string[] = [];
  for (const { path, next } of byCursor.values()) {
    if (next && !byCursor.has(next)) {
      gaps.push(`the nextCursor of ${path} has no page: fetch it with cursor ${next} and pass '${next}=<file>'`);
    }
  }
  for (const [cursor, { path }] of byCursor) {
    if (cursor && !produced.has(cursor)) {
      gaps.push(`the page before ${path} is missing: no passed page has nextCursor ${cursor}`);
    }
  }
  if (!byCursor.has(null)) {
    gaps.push("the first page is missing: pass the response fetched without a cursor as a bare path");
  }
  if (gaps.length) exit(`the onetap pages do not form one chain:\n  ${gaps.join("\n  ")}`);

  const unvisited = new Map(byCursor);
  let cursor: string | null = null;
  for (let page = unvisited.get(cursor); page; page = unvisited.get(cursor)) {
    unvisited.delete(cursor);
    if (!page.next) break;
    if (!unvisited.has(page.next)) {
      exit(`the onetap pages loop: the nextCursor of ${page.path} leads back to a page already in the chain. `
        + "Fetch the feed again from the first page");
    }
    cursor = page.next;
  }
  if (unvisited.size) {
    const stray = [...unvisited.values()].map((page) => page.path).join(", ");
    exit(`not part of the chain that starts at the first page: ${stray}. Pass the pages of one paging run only`);
  }
}

/**
 * Every saved search_vacancies page, in any order, as one list of records.
 *
 * The pages must form one chain (`checkOnetapChain`): judging an incomplete set
 * would report part of the feed as all of it. A page passed twice is read once,
 * and a posting on two pages (the feed moved while it was paged) is kept once.
 */
export function onetapPages(args: string[]): Item[] {
  const pages: SavedPage[] = [];
  for (const arg of args) {
    const { cursor, path } = onetapPageArg(arg);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
      exit(`no onetap page file at ${path} (from the argument ${arg})`);
    }
    const payload = readJson<OnetapPage>(path);
    if (!pages.some((p) => p.cursor === cursor && isDeepStrictEqual(p.payload, payload))) {
      pages.push({ cursor, path, payload });
    }
  }
  checkOnetapChain(pages);
  const records = new Map<string, Item>();
  for (const record of pages.flatMap((page) => normaliseOnetap(page.payload))) {
    if (!records.has(record.ref)) records.set(record.ref, record);
  }
  return [...records.values()];
}

function countBy<T>(rows: T[], key: (row: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  return counts;
}

const listCounts = (counts: Map<string, number>): string =>
  sortedText(counts.keys()).map((name) => `${name}: ${counts.get(name)}`).join(", ");

/**
 * Normalise every source into one list of records to judge.
 *
 * Every record that came back is kept, including postings that look like each
 * other. Collapsing them here would mean guessing from a company and a title
 * which two cards are one job, and a wrong guess hides a vacancy for good —
 * the judge never sees it. The applications-check skill answers the same
 * question afterwards from onetap's own pipeline, where it is a fact rather
 * than a guess, and at that point one extra read is all a duplicate has cost.
 */
function batch(args: { onetap: string[] | null; linkedin: string | null; out: string | null }): void {
  let snapshot = args.linkedin;
  if (snapshot === LAST_COLLECT) {
    snapshot = linkedin.collectPaths().out;
    if (!existsSync(snapshot)) exit(`no LinkedIn snapshot at ${snapshot} — see \`collect-status\``);
  }
  const records = [
    ...(args.onetap ? onetapPages(args.onetap) : []),
    ...(snapshot ? normaliseLinkedin(readJson<LinkedinSnapshot>(snapshot)) : []),
  ];
  if (!records.length) exit("nothing to batch — pass --onetap and/or --linkedin");

  // Gateways come out before judging and before the duplicate check, so the
  // copy of a job with a real form is never outranked by a paywalled one. They
  // are not dropped: each keeps its ref, host and reason, and `route` archives
  // it with a note so the feed stops serving it.
  const gateways = loadGateways();
  const items: Item[] = [];
  const skipped: GatewaySkip[] = [];
  for (const record of records) {
    const gateway = gatewayFor(record, gateways);
    if (!gateway) {
      items.push(record);
      continue;
    }
    skipped.push({
      ref: record.ref, title: record.title, company: record.company,
      host: gateway.matchedHost, gateway: gateway.host, reason: gateway.reason,
    });
  }

  const bySource = countBy(items, (item) => item.source);
  if (skipped.length) {
    log(`${skipped.length} skipped as gateways (${listCounts(countBy(skipped, (g) => g.gateway))}) `
      + "— `route` archives them\n");
  }
  const text = dumps({
    batched_at: nowIso(),
    to_judge: items.length,
    by_source: bySource,
    unreadable: items.filter((item) => item.unreadable).map((item) => item.ref),
    gateway_skipped: skipped,
    items,
  }, { indent: 2 });
  if (args.out) {
    writeFileSync(args.out, `${text}\n`);
    log(`${items.length} to judge (${listCounts(bySource)}) -> ${args.out}\n`);
  } else {
    print(text);
  }
}

// --------------------------------------------------------------------------
// collect
// --------------------------------------------------------------------------

type CollectArgs = {
  out: string | null;
  state: string | null;
  foreground: boolean;
  max_age_days: number | null;
  since_days: number | null;
  max_pages: number | null;
  query: string[] | null;
  location: string[] | null;
  keyword: string[] | null;
  fresh: boolean;
  workers: number | null;
};

const flag = (name: string, value: string | number | null): string[] => (value === null ? [] : [name, String(value)]);
const repeated = (name: string, values: string[] | null): string[] => (values ?? []).flatMap((value) => [name, value]);

/**
 * Run a source's own fetch end to end, so a single-source run is one call.
 *
 * For LinkedIn that is `linkedin.mts collect`: detached from the session by
 * default, interruptible, checkpointed and resumable — see its comments.
 * Running this again with no flags carries on where a stopped run left off.
 *
 * Only sources with a local fetcher can be collected this way. onetap comes
 * through MCP tools the agent calls itself, so it has nothing to run here —
 * save the search_vacancies response to a file and pass it to `batch`.
 *
 * It runs in this process, not in a child: Ctrl-C and SIGTERM reach the
 * collect directly and it can checkpoint before it exits.
 */
const collect = (args: CollectArgs): Promise<void> => linkedin.main([
  "collect",
  ...flag("-o", args.out || null),
  ...flag("--state", args.state || null),
  ...flag("--workers", args.workers),
  ...(args.foreground ? ["--foreground"] : []),
  // No age flag at all: linkedin.mts picks the default window itself (since
  // the last run, capped at filters.json's window).
  ...flag("--max-age-days", args.max_age_days),
  ...flag("--since-days", args.since_days),
  ...flag("--max-pages", args.max_pages || null),
  ...(args.fresh ? ["--fresh"] : []),
  ...repeated("--query", args.query),
  ...repeated("--location", args.location),
  ...repeated("--keyword", args.keyword),
]);

const collectStatus = (args: { out: string | null; state: string | null; json: boolean }): Promise<void> =>
  linkedin.main([
    "collect-status",
    ...flag("-o", args.out || null),
    ...flag("--state", args.state || null),
    ...(args.json ? ["--json"] : []),
  ]);

/** What sources exist, how they are collected, and where their state lives. */
function sources(): void {
  const ledger = dataDir.resolve("linkedin", "ledger.json");
  const judged = existsSync(ledger) ? Object.keys(readJson<Partial<linkedin.Ledger>>(ledger).jobs ?? {}).length : 0;
  const hasSession = Boolean(process.env.LINKEDIN_COOKIE) || existsSync(dataDir.resolve("linkedin", "session.json"));
  print(dumps({
    onetap: {
      collect: "MCP search_vacancies (agent calls it, saves the response)",
      already_judged: "server-side application status (applicationStatus=NONE)",
      write: "bulk_update_applications",
      filters: "saved server-side; useSavedFilters=true",
    },
    linkedin: {
      collect: "triage.mts collect --source linkedin — interruptible, resumable; the same command again carries on",
      already_judged: `linkedin/ledger.json (${judged} recorded)`,
      write: "save/dismiss on LinkedIn (route --apply-linkedin) + create_custom_vacancy for keepers + ledger",
      session: hasSession ? "present"
        : "MISSING — reads work, --apply-linkedin will not; see linkedin-actions.mts check",
      filters: "linkedin/filters.json (no saved search exists on LinkedIn's guest API — this file is the equivalent)",
    },
  }, { indent: 2, ascii: true }));
}

// --------------------------------------------------------------------------
// route
// --------------------------------------------------------------------------

export const FINAL_VERDICTS = ["SAVED", "NOT_INTERESTED", "UNREADABLE"] as const;
type FinalVerdict = (typeof FINAL_VERDICTS)[number];
const isFinal = (verdict: unknown): verdict is FinalVerdict => FINAL_VERDICTS.some((v) => v === verdict);

const PLACEHOLDER_NOTE = new RegExp(
  `placeholder|${WORD_START}(?:tbd|todo|undecided)${WORD_END}|not a verdict`, "iu",
);

/** Fields a judge may set for a new onetap vacancy; the rest comes from the batch. */
const VACANCY_FIELDS = [
  "keywords", "workplaceType", "experienceLevels", "employmentTypes", "salary", "publishedAt",
  "cityIds", "countryIds", "categoryIds",
];

/** What `route -o` still prints, when there is any. */
const BRIEF_FIELDS = ["undecided", "onetap_unreadable", "dropped", "linkedin_applied", "ledger_written"];

type OnetapUpdate = { vacancyId: string; status: string; notes: string };
type LinkedinAction = { job_id: string; verdict: FinalVerdict; action: "save" | "dismiss" };
type RouteArgs = {
  verdicts: string;
  batch: string | null;
  out: string | null;
  only: Source | null;
  apply_linkedin: boolean;
  dismiss_rejections: boolean;
  dry_run: boolean;
  write_ledger: boolean;
  saved_only: boolean;
};
type Applied = { results?: { job_id: string; action: string; ok?: boolean }[] };

function customVacancy(id: string, reason: string, item: Partial<Item>, v: Verdict): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    title: firstChars(item.title || v.title || "", 100),
    companyName: firstChars(item.company || v.company || "", 50),
    link: item.link || linkedin.canonicalLink(id),
    description: firstChars(item.description || "", 20000),
    status: "SAVED",
    notes: firstChars(`Source: LinkedIn ${id}. ${reason}`, 1000),
  };
  for (const field of VACANCY_FIELDS) if (v[field] != null) payload[field] = v[field];
  return payload;
}

/** Turn one verdicts file into the calls each source needs. */
function route(args: RouteArgs): void {
  const saved = readJson<Verdict[] | { verdicts?: Verdict[] }>(args.verdicts);
  const verdicts = Array.isArray(saved) ? saved : saved.verdicts ?? [];
  const judgedBatch = args.batch ? readJson<Batch>(args.batch) : {};
  // `duplicates` too: a collapsed copy still gets a verdict of its own,
  // and its ledger record needs the title and company like any other.
  const items = new Map([...judgedBatch.items ?? [], ...judgedBatch.duplicates ?? []].map((item) => [item.ref, item]));
  const isWanted = (ref: string) => !args.only || ref.startsWith(`${args.only}:`);

  let updates: OnetapUpdate[] = [];
  let actions: LinkedinAction[] = [];
  const creates: Record<string, unknown>[] = [];
  const ledger: Partial<linkedin.LedgerRecord>[] = [];
  const undecided: { ref: string; question: string }[] = [];
  const dropped: { ref: string; verdict: unknown }[] = [];
  const badNotes: { ref: string; verdict: string; note: string }[] = [];
  const onetapUnreadable: { ref: string; reason: string }[] = [];
  let skipped = 0;

  for (const v of verdicts) {
    const ref = required(v, "ref");
    if (!isWanted(ref)) {
      skipped += 1;
      continue;
    }
    const { verdict } = v;
    const item: Partial<Item> = items.get(ref) ?? {};
    let reason = strip(v.reason || "");

    if (verdict === "UNDECIDED") {
      // Deliberately not written anywhere, so it resurfaces next run.
      undecided.push({ ref, question: v.question || reason });
      continue;
    }
    if (!isFinal(verdict)) {
      dropped.push({ ref, verdict });
      continue;
    }
    if (verdict === "UNREADABLE" && !reason) reason = strip(item.unreadable || "");
    if (!reason || PLACEHOLDER_NOTE.test(reason)) {
      badNotes.push({ ref, verdict, note: reason });
      continue;
    }

    const [source, id] = splitRef(ref);
    if (source === "onetap") {
      // onetap has no UNREADABLE status: bulk_update_applications rejects
      // the whole call over one such item. An onetap posting is usually
      // only truncated, not gone, so it is written nowhere and comes back
      // next run, like UNDECIDED; the report lists it.
      if (verdict === "UNREADABLE") onetapUnreadable.push({ ref, reason });
      else updates.push({ vacancyId: id, status: verdict, notes: firstChars(reason, 1000) });
    } else if (source === "linkedin") {
      if (verdict === "SAVED") creates.push(customVacancy(id, reason, item, v));
      // SAVED bookmarks the job on LinkedIn, NOT_INTERESTED dismisses it
      // so the card stops coming back in search. UNREADABLE is neither:
      // the posting is already gone.
      if (verdict !== "UNREADABLE") {
        actions.push({ job_id: id, verdict, action: verdict === "SAVED" ? "save" : "dismiss" });
      }
      ledger.push({
        job_id: id,
        title: item.title || v.title,
        company: item.company || v.company,
        verdict,
        reason,
        onetap_vacancy_id: v.onetap_vacancy_id,
      });
    } else {
      exit(`unknown source in ref ${quoted(ref)}`);
    }
  }

  // Gateway skips carry no verdict from a judge: they were filtered out of the
  // batch by policy. They are written as ARCHIVED, not NOT_INTERESTED — nobody
  // judged the job, it is just unreachable. Only onetap has a place to write it.
  let archived = 0;
  for (const g of judgedBatch.gateway_skipped ?? []) {
    if (!isWanted(g.ref)) continue;
    const [source, id] = splitRef(g.ref);
    if (source !== "onetap") continue;
    updates.push({
      vacancyId: id,
      status: "ARCHIVED",
      notes: firstChars(`gateway: ${g.gateway}, skipped by policy (${g.reason})`, 1000),
    });
    archived += 1;
  }

  // A save-only run (the candidate asked for saves, not dismissals) writes the
  // keepers and nothing else, gateway archives included; the rest is reported, and
  // the feed serves it again.
  let withheld: object[] = [];
  if (args.saved_only) {
    withheld = [
      ...updates.filter((u) => u.status !== "SAVED"),
      ...actions.filter((a) => a.action !== "save").map((a) => ({ linkedin_job_id: a.job_id, status: a.verdict })),
    ];
    updates = updates.filter((u) => u.status === "SAVED");
    actions = actions.filter((a) => a.action === "save");
    archived = 0;
  }

  if (dropped.length) {
    log(`NOTE: ${dropped.length} verdicts are not final and were NOT written: `
      + `${dropped.map((d) => `${d.ref} (${quoted(d.verdict)})`).join(", ")}\n`);
  }
  if (onetapUnreadable.length) {
    log(`NOTE: ${onetapUnreadable.length} onetap postings are UNREADABLE and were NOT written (onetap has no such `
      + `status; they resurface next run): ${onetapUnreadable.map((u) => u.ref).join(", ")}\n`);
  }
  if (badNotes.length) {
    exit("refusing to route: a written verdict needs a real note, not an empty or placeholder one:\n"
      + badNotes.map((b) => `  ${b.ref} ${b.verdict}: ${quoted(b.note)}`).join("\n"));
  }

  const saves = actions.filter((a) => a.action === "save");
  // Dismissals are opt-in. One sweep rejects thousands of postings, and every
  // dismissal is a write on the candidate's real account, sent one at a time
  // with its pause — hours of writes for the largest group in the batch. So
  // --apply-linkedin bookmarks the keepers and leaves the rejections alone;
  // the ledger is already their record, and it is what stops this script
  // re-reading them. Ask the candidate before passing --dismiss-rejections.
  const toSend = args.dismiss_rejections ? actions : saves;
  const dismissalsWithheld = actions.length - toSend.length;
  const result: Record<string, unknown> = {
    onetap_bulk_update_applications: { items: updates },
    linkedin_create_custom_vacancy: creates,
    linkedin_actions: actions,
    undecided,
    onetap_unreadable: onetapUnreadable,
    dropped,
    counts: {
      onetap_updates: updates.length,
      linkedin_creates: creates.length,
      linkedin_saves: saves.length,
      linkedin_dismissals: actions.length - saves.length,
      linkedin_ledger: ledger.length,
      undecided: undecided.length,
      onetap_unreadable: onetapUnreadable.length,
      gateway_archived: archived,
      ...(args.only ? { skipped_other_sources: skipped } : {}),
      ...(args.saved_only ? { withheld: withheld.length } : {}),
      linkedin_dismissals_withheld: dismissalsWithheld,
    },
    ...(args.saved_only ? { withheld } : {}),
  };

  if (toSend.length && args.apply_linkedin) {
    const applied = applyOnLinkedin(toSend, args.dry_run);
    result.linkedin_applied = applied;
    // Only the calls LinkedIn actually accepted go on the ledger record, so
    // a failed dismiss is visible instead of being papered over.
    const done = new Map((applied.results ?? []).filter((r) => r.ok).map((r) => [r.job_id, r.action]));
    for (const entry of ledger) {
      const action = done.get(entry.job_id ?? "");
      if (action !== undefined) entry.linkedin_action = action;
    }
  } else if (toSend.length) {
    log(`NOTE: ${toSend.length} LinkedIn calls NOT sent (pass --apply-linkedin)\n`);
  }

  if (dismissalsWithheld) {
    log(`NOTE: ${dismissalsWithheld} dismissals withheld. Rejections stay in the ledger and are left alone on LinkedIn `
      + "— ask the candidate before passing --dismiss-rejections\n");
  }

  if (ledger.length && args.write_ledger) {
    const { code, err } = io.runScript(LINKEDIN, ["record"], dumps(ledger));
    if (code !== 0) exit(`ledger write failed:\n${err}`);
    log(err);
    result.ledger_written = true;
  } else if (ledger.length) {
    result.ledger_pending = ledger;
    log(`NOTE: ${ledger.length} LinkedIn verdicts NOT written to the ledger (pass --write-ledger once the onetap calls `
      + "have gone through)\n");
  }

  if (!args.out) {
    print(dumps(result, { indent: 2 }));
    return;
  }
  // The payloads carry whole descriptions. They go to the file once; what is printed is what
  // the agent acts on, and the create calls by index.
  writeFileSync(args.out, dumps(result, { indent: 1 }));
  const brief: Record<string, unknown> = { out: absolute(args.out), counts: result.counts };
  for (const key of BRIEF_FIELDS) if (isFilled(result[key])) brief[key] = result[key];
  if (creates.length) {
    const ids = ledger.filter((entry) => entry.verdict === "SAVED").map((entry) => entry.job_id);
    brief.linkedin_create_custom_vacancy = creates.map((call, i) => `[${i}] ${ids[i]}: ${call.companyName} - ${call.title}`);
  }
  print(dumps(brief));
}

function applyOnLinkedin(actions: LinkedinAction[], isDryRun: boolean): Applied {
  const { code, out, err } = io.runScript(
    LINKEDIN_ACTIONS, [...(isDryRun ? ["--dry-run"] : []), "apply", "-"], dumps(actions),
  );
  log(err);
  let applied: Applied;
  try {
    applied = JSON.parse(out) as Applied;
  } catch {
    exit(`linkedin actions failed:\n${out}\n${err}`);
  }
  if (code !== 0) log("NOTE: some LinkedIn actions failed — see linkedin_applied\n");
  return applied;
}

// --------------------------------------------------------------------------
// report
// --------------------------------------------------------------------------

/** data/triage/<date>-vacancies.md, numbered from the second run of a day on. */
function reportPath(): string {
  const folder = dataDir.dataPath("triage");
  mkdirSync(folder, { recursive: true });
  const stem = join(realpathSync(folder), `${localDate()}-vacancies`);
  let path = `${stem}.md`;
  for (let n = 2; existsSync(path); n++) path = `${stem}-${n}.md`;
  return path;
}

function report(args: { source: string }): void {
  const text = readText(args.source === "-" ? 0 : args.source);
  if (!strip(text)) exit("refusing to write an empty report");
  const path = reportPath();
  writeFileSync(path, text.endsWith("\n") ? text : `${text}\n`);
  print(`report written to ${path}`);
}

// --------------------------------------------------------------------------
// parallel judging
// --------------------------------------------------------------------------

const VERDICTS = ["SAVED", "NOT_INTERESTED", "UNDECIDED", "UNREADABLE"];

function loadItems(path: string): Item[] {
  const data = readJson<Item[] | { items: Item[] }>(path);
  return Array.isArray(data) ? data : required(data, "items");
}

const isFilled = (value: unknown): boolean =>
  Boolean(value) && (typeof value !== "object" || Object.keys(value as object).length > 0);

/** One posting the way a judge should read it. The aggregator's keywords
 *  are left out on purpose - Gate 0: the description decides. */
function renderItem(n: number, item: Item): string {
  const lines = [
    "=".repeat(100),
    `[${n}] ${item.ref} | ${shown(item.company)} | ${shown(item.title)}`,
    `loc=${shown(item.location)} wp=${shown(item.workplace)} exp_wp=${shown(item.expected_workplace)} `
      + `seniority_tag=${shown(item.seniority_tag)} posted=${shown(item.published_at)}`,
  ];
  if (isFilled(item.salary)) lines.push(`SALARY: ${dumps(item.salary)}`);
  if (item.salary_hints?.length) lines.push(`SALARY_HINTS: ${item.salary_hints.join(" | ")}`);
  if (isFilled(item.duplicates_disagree_on)) {
    lines.push(`DUPLICATES_DISAGREE_ON: ${dumps(item.duplicates_disagree_on)}`);
  }
  lines.push(`${"-".repeat(40)} DESCRIPTION ${"-".repeat(40)}`);
  lines.push(item.description || "(no description - verdict UNREADABLE)");
  return `${lines.join("\n")}\n`;
}

/**
 * Runs of rendered postings: at most `size` postings and `maxChars` characters
 * each, so a judge reads a file in one call. A posting longer than the cap gets
 * a file of its own.
 */
function splitChunks(items: Item[], size: number, maxChars: number): { refs: string[]; text: string; chars: number }[] {
  const parts: { refs: string[]; text: string; chars: number }[] = [];
  for (const [i, item] of items.entries()) {
    const text = renderItem(i + 1, item);
    const chars = charLength(text);
    const part = parts.at(-1);
    if (!part || part.refs.length >= size || part.chars + chars > maxChars) {
      parts.push({ refs: [item.ref], text, chars });
      continue;
    }
    part.refs.push(item.ref);
    part.text += text;
    part.chars += chars;
  }
  return parts;
}

type ChunkArgs = {
  batch: string; out_dir: string; size: number; max_chars: number; agents: number; agent_chars: number;
};

/** Split a batch into files for parallel judges, balanced across agents. */
function chunk(args: ChunkArgs): void {
  if (args.size < 1) exit("--size must be at least 1");
  if (args.agent_chars < 1) exit("--agent-chars must be at least 1");
  const items = loadItems(args.batch);
  mkdirSync(args.out_dir, { recursive: true });
  const chunks = splitChunks(items, args.size, args.max_chars).map(({ refs, text, chars }, i) => {
    const number = String(i).padStart(3, "0");
    writeFileSync(join(args.out_dir, `chunk_${number}.txt`), text);
    return { file: `chunk_${number}.txt`, verdicts: `v_${number}.json`, refs, chars };
  });

  // Biggest files first, each to the least-loaded agent, so the agents finish
  // together instead of one of them carrying all the long postings.
  // An agent re-reads its whole context on every call, so one that carries 60 chunks pays
  // for the first of them 60 times. More, shorter-lived agents judge the same postings.
  const total = chunks.reduce((sum, { chars }) => sum + chars, 0);
  const atOnce = Math.max(1, args.agents);
  const count = Math.min(Math.max(atOnce, Math.ceil(total / args.agent_chars)), Math.max(1, chunks.length));
  const agents = Array.from({ length: count }, () => ({ chunks: [] as string[], chars: 0 }));
  for (const { file, chars } of [...chunks].sort((a, b) => b.chars - a.chars)) {
    const agent = agents.reduce((least, other) => (other.chars < least.chars ? other : least));
    agent.chunks.push(file);
    agent.chars += chars;
  }
  for (const agent of agents) agent.chunks.sort(compareText);

  writeFileSync(join(args.out_dir, "manifest.json"), dumps({
    batch: absolute(args.batch), items: items.length, chunks, agents,
  }, { indent: 2 }));
  print(dumps({
    items: items.length, chunks: chunks.length, agents, at_once: atOnce, out_dir: absolute(args.out_dir),
  }, { ascii: true }));
}

// Reasons are typed on one line, often in ASCII ('znajomosc'), over a posting
// written in Polish with bullets, labels and odd spacing. Both sides are folded
// and then squashed to letters and digits before comparing - measured on the
// 2026-09-10 batch, spacing and bullets alone made 4 of 8 real quotes look
// invented.
const FOLDED: Record<string, string> = {
  "ł": "l", "Ł": "L", "’": "'", "‘": "'", "“": '"', "”": '"', "„": '"',
};
const TO_FOLD = new RegExp(`[${Object.keys(FOLDED).join("")}]`, "g");
/** Accents a letter was decomposed into. Variation selectors are marks too, but not accents. */
const ACCENTS = /(?![\ufe00-\ufe0f])\p{Mn}/gu;
const SPACES = new RegExp(`[${SPACE}]+`, "g");
const QUOTE = new RegExp(`(?<!${WORD})['"‘“„]([^\\n]+?)['"’”](?!${WORD})`, "gu");
const MIN_QUOTE = 8;

export const fold = (text: string | null | undefined): string => strip(
  (text ?? "").replace(TO_FOLD, (ch) => FOLDED[ch] ?? ch)
    .normalize("NFKD").replace(ACCENTS, "").toLowerCase().replace(SPACES, " "),
);

const squash = (text: string): string => text.replace(/[^0-9a-z]+/g, "");

/** The quoted fragments of a reason, split where the quote elides. */
export function quotesIn(reason: string | null | undefined): string[] {
  return [...(reason ?? "").matchAll(QUOTE)]
    .flatMap(([, quote = ""]) => quote.split(/\.\.\.|…/))
    .map((fragment) => stripChars(fold(fragment), " .,;:"))
    // Length is judged before squashing, so a short real quote such as
    // '2-5+ years' still counts as one.
    .filter((fragment) => charLength(fragment) >= MIN_QUOTE && squash(fragment));
}

function structuralProblem(v: Verdict): string | null {
  if (!VERDICTS.includes(v.verdict ?? "")) return `unknown verdict ${quoted(v.verdict)}`;
  if (v.verdict === "UNDECIDED" && !v.question) return "UNDECIDED without a question";
  if ((v.verdict === "SAVED" || v.verdict === "NOT_INTERESTED") && !v.reason) return `${v.verdict} without a reason`;
  return null;
}

type Recheck = { ref: string; why: string; missing?: string[] };

/** A rejection whose quote is not in the posting, or that quotes nothing. */
function recheckQuotes(v: Verdict, item: Item): Recheck | null {
  const quotes = quotesIn(v.reason);
  if (!quotes.length) return { ref: v.ref, why: "no quote" };
  const posting = squash(fold([item.title, item.location, item.description].map((field) => field || "").join(" ")));
  const missing = quotes.filter((quote) => !posting.includes(squash(quote)));
  return missing.length ? { ref: v.ref, why: "quote not in the posting", missing } : null;
}

/** The judges' files in name order; none when the folder is missing. */
const verdictFiles = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((name) => /^v_.*\.json$/s.test(name)).sort(compareText) : [];

/**
 * Collect the judges' verdict files into one, and check them.
 *
 * A structural gap stops the merge: a posting without a verdict is written
 * nowhere and quietly comes back, and one judged twice has no single answer.
 * A quote that is not in the posting does not stop it - it goes to `recheck`,
 * because a rejection nobody re-reads must at least cite text that exists.
 * Keepers and questions are not checked here: the main agent reads all of
 * them anyway.
 */
function merge(args: { batch: string; dir: string; out: string; partial: boolean }): void {
  const items = new Map(loadItems(args.batch).map((item) => [item.ref, item]));
  const files = verdictFiles(args.dir);
  if (!files.length) exit(`no v_*.json verdict files in ${args.dir} - check --dir; nothing written`);

  const judgedIn = new Map<string, string>();
  const verdicts: Verdict[] = [];
  const recheck: Recheck[] = [];
  const problems: string[] = [];
  for (const file of files) {
    for (const v of readJson<Verdict[]>(join(args.dir, file))) {
      const ref = shown(v.ref);
      const earlier = judgedIn.get(ref);
      if (earlier !== undefined) {
        problems.push(`${ref}: judged twice (${earlier} and ${file})`);
        continue;
      }
      judgedIn.set(ref, file);
      const item = items.get(ref);
      if (!item) {
        problems.push(`${ref}: not in the batch (${file})`);
        continue;
      }
      const problem = structuralProblem(v);
      if (problem) problems.push(`${ref}: ${problem}`);
      verdicts.push(v);
      const doubt = v.verdict === "NOT_INTERESTED" ? recheckQuotes(v, item) : null;
      if (doubt) recheck.push(doubt);
    }
  }
  const unjudged = [...items.keys()].filter((ref) => !judgedIn.has(ref));
  if (!args.partial) problems.push(...unjudged.map((ref) => `${ref}: no verdict`));

  const summary: Record<string, unknown> = {
    files: files.length,
    batch: items.size,
    verdicts: verdicts.length,
    counts: Object.fromEntries(VERDICTS.map((name) => [name, verdicts.filter((v) => v.verdict === name).length])),
    problems,
    recheck,
    ...(args.partial ? { unjudged } : {}),
  };
  if (problems.length) {
    print(dumps(summary, { indent: 2 }));
    exit(`${problems.length} structural problem(s) - nothing written`);
  }
  writeFileSync(args.out, dumps(verdicts, { indent: 1 }));
  print(dumps({ ...summary, out: args.out }, { indent: 2 }));
}

// --------------------------------------------------------------------------
// command line
// --------------------------------------------------------------------------

export const program: Program = {
  name: "triage.mts",
  doc: DOC,
  commands: [
    command<Parameters<typeof batch>[0]>({
      name: "batch",
      help: "normalise every source into one batch to judge",
      options: [
        {
          flags: ["--onetap"], kind: "many",
          help: "every saved search_vacancies page, in any order: the first as a bare path, each later one as "
            + "'<cursor>=<path>' with the cursor that fetched it; refused unless they form one chain",
        },
        {
          flags: ["--linkedin"], kind: "maybe", bare: LAST_COLLECT,
          help: "a lib/linkedin.mts collect or fetch output; with no path, the snapshot of the last collect",
        },
        { flags: ["-o", "--out"], help: "write the batch here instead of stdout" },
      ],
      run: batch,
    }),
    command<CollectArgs>({
      name: "collect",
      help: "run one source's fetch end to end",
      options: [
        { flags: ["--source"], required: true, choices: ["linkedin"] },
        {
          flags: ["-o", "--out"],
          help: "where to write the fetched jobs (default: the collect folder in data/cache/, which collect-status and "
            + "`batch --linkedin` read)",
        },
        { flags: ["--state"], help: "the run's folder — see linkedin.mts collect" },
        { flags: ["--foreground"], kind: "switch", help: "run in this process instead of detached — for debugging" },
        {
          flags: ["--max-age-days"], type: "int",
          help: "search the last N days (narrowed at LinkedIn itself). Default: since the last run, capped at "
            + "filters.json's window — see lib/linkedin.mts search --help",
        },
        {
          flags: ["--since-days"], type: "float",
          help: "exact window at the source, fractional days ok — for an ask like 'since Saturday 14:00'; a narrower "
            + "one on resume cuts down a run under way",
        },
        { flags: ["--max-pages"], type: "int" },
        { flags: ["--query"], kind: "append", help: "run only this expanded cell (repeatable)" },
        { flags: ["--location"], kind: "append", help: "run only this location group (repeatable)" },
        { flags: ["--keyword"], kind: "append", help: "run only this keyword (repeatable)" },
        {
          flags: ["--fresh"], kind: "switch",
          help: "throw away the run there is — interrupted, or finished and not yet judged — and start a new one",
        },
        { flags: ["--workers"], type: "int", help: "parallel description fetches (SKILL.md step 0; capped at 4)" },
      ],
      run: collect,
    }),
    command<Parameters<typeof collectStatus>[0]>({
      name: "collect-status",
      help: "where the LinkedIn collect stands",
      options: [
        { flags: ["-o", "--out"] },
        { flags: ["--state"] },
        { flags: ["--json"], kind: "switch", help: "the same, as JSON" },
      ],
      run: collectStatus,
    }),
    command({ name: "sources", help: "list sources, their state and their filters", run: sources }),
    command<RouteArgs>({
      name: "route",
      help: "split verdicts into per-source calls",
      positionals: [{ name: "verdicts", count: "one" }],
      options: [
        { flags: ["--batch"], help: "the batch output, for titles and descriptions" },
        {
          flags: ["-o", "--out"],
          help: "write the calls here and print only the counts and what needs an answer",
        },
        { flags: ["--only"], choices: SOURCES, help: "route only this source's verdicts, ignoring the rest" },
        {
          flags: ["--apply-linkedin"], kind: "switch",
          help: "bookmark the keepers on LinkedIn itself (needs a session). Rejections are NOT dismissed unless "
            + "--dismiss-rejections",
        },
        {
          flags: ["--dismiss-rejections"], kind: "switch",
          help: "with --apply-linkedin, also dismiss every NOT_INTERESTED job on LinkedIn. Off by default — ask the "
            + "candidate first",
        },
        {
          flags: ["--dry-run"], kind: "switch",
          help: "with --apply-linkedin, print the LinkedIn calls without sending them",
        },
        { flags: ["--write-ledger"], kind: "switch", help: "commit the LinkedIn verdicts to the ledger" },
        {
          flags: ["--saved-only"], kind: "switch",
          help: "write only SAVED: the other final verdicts go to `withheld` for the report, for a run where the "
            + "candidate asked for saves, not dismissals",
        },
      ],
      run: route,
    }),
    command<{ source: string }>({
      name: "report",
      help: "write the run report to data/triage/<date>-vacancies.md",
      positionals: [{
        name: "source", count: "optional", default: "-",
        help: "the Markdown report, or - (default) to read it from stdin",
      }],
      run: report,
    }),
    command<ChunkArgs>({
      name: "chunk",
      help: "split a batch into files for parallel judges",
      options: [
        { flags: ["--batch"], required: true, help: "the clustered batch" },
        { flags: ["-o", "--out-dir"], required: true, help: "where to write the files" },
        { flags: ["--size"], type: "int", default: 15, help: "postings per file (default 15)" },
        {
          flags: ["--max-chars"], type: "int", default: 60000,
          help: "characters per file, so one Read takes it whole (default 60000)",
        },
        {
          flags: ["--agents"], type: "int", default: 1,
          help: "how many judges work at once; a large batch is balanced across more",
        },
        {
          flags: ["--agent-chars"], type: "int", default: 240000,
          help: "most characters one judge carries (default 240000)",
        },
      ],
      run: chunk,
    }),
    command<Parameters<typeof merge>[0]>({
      name: "merge",
      help: "merge the judges' verdict files and check them",
      options: [
        { flags: ["--batch"], required: true, help: "the clustered batch the files came from" },
        { flags: ["--dir"], required: true, help: "the chunk directory holding v_*.json" },
        { flags: ["-o", "--out"], required: true, help: "where to write the merged verdicts" },
        {
          flags: ["--partial"], kind: "switch",
          help: "a run that stopped early: postings with no verdict are listed under `unjudged` instead of stopping the "
            + "merge; every other check still runs",
        },
      ],
      run: merge,
    }),
  ],
};

export const main = (argv: string[]): Promise<void> => runProgram(program, argv);

runIfMain(import.meta.url, main);
