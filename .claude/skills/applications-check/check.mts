import { writeFileSync } from "node:fs";
import { command, exit, log, print, runIfMain, runProgram, type Option, type Program } from "../job-triage/lib/cli.mts";
import { nowIso } from "../job-triage/lib/dates.mts";
import { Float, dumps, has, readJson, required } from "../job-triage/lib/json.mts";
import { charLength, compareText, firstChars, fixed, shown, sortedText, strip } from "../job-triage/lib/text.mts";
import { buildClusters, byWorth, enrich, groupPairs, infoScore } from "./lib/clusters.mts";
import { STRICTNESS, decide, isGone, loadPolicy, pipelineGroups, statusRank } from "./lib/companies.mts";
import { describeCandidates, missingLine, type DescribeArgs } from "./lib/descriptions.mts";
import { cleanWords, companyKey, companyResolver, linkKey } from "./lib/keys.mts";
import { keepers, match, reasonFor } from "./lib/matching.mts";
import {
  flattenCandidates, loadBatch, loadJsonArg, loadVerdicts, normaliseApplication, refuseTruncated, settledApplications,
  type AgencyPair, type Application, type Batch, type SuspectedGroup, type Tracked, type Vacancy, type Verdict,
} from "./lib/records.mts";

const DOC = `Answer, for every vacancy in a triage run, whether this job is already known.

Known has two meanings and this script covers both:

  in the batch     the aggregators hand back the same job several times. One
                   posting arrives from Just Join IT, Indeed and the employer
                   feed, and none of the three is in the pipeline yet, so
                   nothing downstream would catch them.
  in the pipeline  the candidate already saved, applied to, or rejected this
                   job on an earlier run, or from the other source.

    batch -> cluster -> judge the primaries -> queries
          -> get_my_applications (MCP) -> match -> route

    cluster   collapse the duplicates inside one batch, keeping the copy that
              carries the most information and enriching it from the rest
    queries   what to ask onetap, one call per company holding a keeper
    match     expand each cluster verdict back onto its duplicates, then flip
              keepers that are already in the pipeline to NOT_INTERESTED

Both halves obey the same rule: a wrong collapse costs a vacancy, because the
candidate never learns it existed, while a missed one costs a single extra
read. So clustering merges only what the evidence settles, everything doubtful
is reported instead of merged, and no duplicate is ever dropped in silence —
it inherits its primary's verdict and is written back to its own source.

There are 6000+ applications on the account, so the pipeline half never dumps
them: get_my_applications takes a free-text \`query\` over title, company AND
notes, so one call per company covers every keeper from that company. It
over-returns; the matching below is what makes it precise.`;

const json = (value: unknown): string => dumps(value, { indent: 2 });
const writeJson = (path: string, value: unknown): void => writeFileSync(path, `${json(value)}\n`);

// --------------------------------------------------------------------------
// cluster
// --------------------------------------------------------------------------

/**
 * Collapse the duplicates inside one batch before anything is judged.
 *
 * The aggregators are the reason this is needed: one posting arrives from
 * Just Join IT, from Indeed and from the employer's own feed, and none of the
 * three is in the pipeline yet, so the pipeline check cannot catch them.
 *
 * Nothing is discarded. A duplicate keeps its ref, its link and its verdict —
 * it simply inherits the verdict of the copy that was judged, and is written
 * back to its own source so it stops being served again.
 */
export function cluster(args: { batch: string; out: string | null }): void {
  const batch = readJson<Batch>(args.batch);
  const items = batch.items ?? [];
  const at = (i: number): Vacancy => items[i] as Vacancy;
  const { clusters, suspects, agencies } = buildClusters(items);
  const rank = batch.source === "pipeline" ? statusRank : () => 0;

  const primaries: Vacancy[] = [];
  const duplicates: Vacancy[] = [];
  const report: object[] = [];
  for (const members of clusters) {
    const [primary, ...others] = byWorth(members.map(at), rank) as [Vacancy, ...Vacancy[]];
    primaries.push(primary);
    if (!others.length) continue;
    const { borrowed, disputed } = enrich(primary, others);
    primary.also_seen_as = others.map((o) => ({
      ref: o.ref, source: required(o, "source"), link: o.link, board: o.board, title: o.title,
    }));
    if (Object.keys(borrowed).length) primary.enriched_from = borrowed;
    for (const o of others) o.duplicate_of = primary.ref;
    duplicates.push(...others);
    const disagreeOn = sortedText(Object.keys(disputed));
    report.push({
      primary: primary.ref,
      disagree_on: disagreeOn.length ? disagreeOn : null,
      company: primary.company,
      title: primary.title,
      link: primary.link,
      kept_because: {
        info_score: infoScore(primary),
        beat: new Map(others.map((o) => [o.ref, infoScore(o)])),
      },
      enriched_from: borrowed,
      collapsed: others.map((o) => o.ref),
    });
  }

  // One line per group of lookalikes, not one per pair: Company C's five spun
  // postings are nine pairs, and nine rows say nothing the one row does not.
  const collapsed = new Set(duplicates.map((d) => d.ref));
  const live = suspects.filter(({ i, j }) => !collapsed.has(at(i).ref) && !collapsed.has(at(j).ref));
  const suspected = groupPairs(live).map(({ members, scores }) => ({
    company: at(members[0] ?? 0).company,
    refs: members.map((m) => at(m).ref),
    titles: members.map((m) => at(m).title),
    containment: [new Float(Math.min(...scores)), new Float(Math.max(...scores))],
    note: "judged separately - too close to ignore, not close enough to "
      + "merge. Read them as a set: if the gates land differently on "
      + "two of these, say why in the notes.",
  }));

  // Never merged, always asked. Which agency to go through is a decision
  // about the candidate's own applications, not a fact about the postings.
  const crossCompany = agencies.map(({ i, j, score }) => {
    const [a, b] = [at(i), at(j)];
    return {
      pair: [a.ref, b.ref],
      containment: new Float(score),
      companies: [a.company, b.company],
      titles: [a.title, b.title],
      links: [a.link, b.link],
      question: `${shown(a.company)} and ${shown(b.company)} are `
        + `advertising what reads as one role (${fixed(score * 100, 0)}% of the shorter `
        + "description is shared). Two agencies on one end client, most "
        + "likely. Ask the candidate which to go through - applying via "
        + "both can sink both. Judged separately until they answer.",
    };
  });

  const summary = {
    to_judge: primaries.length,
    collapsed: duplicates.length,
    clusters: report,
    suspected_duplicates: suspected,
    same_job_different_company: crossCompany,
  };
  const out = { ...batch, clustered_at: nowIso(), ...summary, items: primaries, duplicates };
  if (!args.out) return print(json(out));
  writeJson(args.out, out);
  log(`${items.length} records -> ${primaries.length} to judge, `
    + `${duplicates.length} collapsed, ${suspected.length} suspected `
    + `and ${crossCompany.length} cross-company group(s) found `
    + `pre-verdict -> ${args.out}. Neither band merges anything, `
    + "so report only what `match` says is still live once "
    + "the primaries are judged.\n");
  print(json(summary));
}

// --------------------------------------------------------------------------
// queries
// --------------------------------------------------------------------------

/** The get_my_applications calls to make — one per company, not per keeper. */
export function queries(args: { queue: string | null; verdicts: string | null; batch: string | null }): void {
  const wanted = args.queue
    ? flattenCandidates(readJson(args.queue)).applications.map(normaliseApplication)
    : keepers(loadVerdicts(args.verdicts ?? ""), loadBatch(args.batch));

  // Group on the normalised company, not the raw string: "Company E" from LinkedIn
  // and "Company E Ltd" from onetap are one company and deserve one call. The
  // shortest spelling is the one sent, because the search is a partial match
  // and the shorter string is the one both spellings contain.
  const groups = new Map<string, { query: string; refs: string[] }>();
  for (const { company, title, ref } of wanted) {
    const name = strip(company || "");
    // No company to search on: fall back to the longest words of the
    // title, which is what the free-text search can still bite on.
    const query = name || cleanWords(title).filter((w) => w.length > 4).slice(0, 3).join(" ");
    if (!query) continue;
    const key = name ? companyKey(name) : query;
    const group = groups.get(key) ?? { query, refs: [] };
    if (charLength(query) < charLength(group.query)) group.query = query;
    group.refs.push(ref);
    groups.set(key, group);
  }
  const byQuery = new Map([...groups.values()].map((g) => [g.query, g.refs]));

  print(json({
    keepers: wanted.length,
    calls: byQuery.size,
    how: "get_my_applications(query=<query>, limit=100). Save every "
      + "response into one JSON object keyed by the query string, then "
      + `run \`check.mts ${args.queue ? "companies" : "match"} --candidates <that file>\`.`,
    queries: [...byQuery].sort(([a], [b]) => compareText(a, b)).map(([query, refs]) => ({ query, for: refs })),
  }));
}

// --------------------------------------------------------------------------
// match
// --------------------------------------------------------------------------

/**
 * Give every collapsed duplicate the verdict its primary received.
 *
 * A duplicate is always NOT_INTERESTED, even when its primary is saved: one
 * job belongs in the pipeline once. Left unwritten it would simply come back
 * on the next run, which is the whole reason the aggregators keep serving it.
 */
function expandClusters(verdicts: Verdict[], duplicates: Vacancy[]): Verdict[] {
  const byRef = new Map(verdicts.map((v) => [v.ref, v]));
  return duplicates.flatMap((duplicate) => {
    const primary = byRef.get(duplicate.duplicate_of ?? "");
    if (byRef.has(duplicate.ref) || !primary || primary.verdict === "UNDECIDED") return [];
    const reason = strip(primary.reason || "");
    return [{
      ref: duplicate.ref,
      verdict: "NOT_INTERESTED",
      reason: firstChars(
        `Duplicate of ${primary.ref} - the same posting from `
        + `another board, judged there as ${shown(primary.verdict)}`
        + (reason ? `: ${reason}` : ""), 1000),
      duplicate_of: primary.ref,
      was: primary.verdict,
    }];
  });
}

/**
 * Does this group still matter once every member has a verdict?
 *
 * Both suspected_duplicates and same_job_different_company are reported
 * at cluster time, before any verdict exists - clustering happens before
 * judging on purpose, to save the reads a real merge collapses (see
 * AUTO_MERGE in lib/similarity.mts). But neither band actually merges
 * anything: every member is read and judged on its own regardless, so
 * nothing is lost by asking the candidate about a group only after its
 * members are judged - and most groups turn out to be entirely
 * NOT_INTERESTED, at which point "which agency should I apply through" or
 * "read these as a set" is a question about a job nobody wants.
 *
 * A ref missing a verdict counts as live rather than rejected - never drop
 * a group because of a gap that should have failed `merge` earlier.
 */
const isLiveGroup = (refs: string[], verdictByRef: Map<string, string | undefined>): boolean =>
  refs.some((ref) => verdictByRef.get(ref) !== "NOT_INTERESTED");

/** Containments keep their fraction when a group is written again: 1.0, never 1. */
const withFloats = <T extends SuspectedGroup | AgencyPair>(group: T): object => {
  const { containment } = group;
  if (containment === undefined) return group;
  return {
    ...group,
    containment: Array.isArray(containment) ? containment.map((score) => new Float(score)) : new Float(containment),
  };
};

type MatchArgs = DescribeArgs & { verdicts: string; candidates: string; batch: string | null; events: string | null };

/** Flip the keepers that are already in the pipeline, and settle what clustering left open. */
export async function matchKeepers(args: MatchArgs): Promise<void> {
  const verdicts = loadVerdicts(args.verdicts);
  const batch = loadBatch(args.batch);
  const wanted = keepers(verdicts, batch);
  const { applications, truncated } = flattenCandidates(readJson(args.candidates));
  refuseTruncated(truncated);

  const companyOf = companyResolver([
    ...wanted.map((k) => k.company), ...applications.map((app) => app.vacancy?.companyName),
  ]);
  const candidates = applications
    .filter((app) => app.vacancy?.id || app.vacancyId)
    .map((app) => ({ app, record: normaliseApplication(app) }));

  // Descriptions are read only for the records that share a company with a
  // keeper — the only ones match() compares text against.
  const companies = new Set(wanted.map((k) => companyOf(k.company)).filter(Boolean));
  const toRead = candidates.map((c) => c.record).filter((record) => companies.has(companyOf(record.company)));
  const missing = await describeCandidates(toRead, args);
  if (missing.length) {
    exit(`${missing.length} tracked record(s) share a company with a keeper but `
      + "have no description to compare, so a re-listed copy under a new "
      + "title would pass unseen. Read each with get_vacancy, save the "
      + "responses as they came, keyed by vacancy id "
      + "('{\"<vacancy id>\": <get_vacancy response>}'), and re-run with "
      + "--descriptions <that file>. A response with no descriptionText "
      + `means the posting has none; the title rules decide it:\n${missing.map(missingLine).join("\n")}`);
  }

  const settled = args.events ? settledApplications(readJson(args.events)) : new Set<string>();
  const hits: object[] = [];
  const flipped = new Map<string, string>();
  const asked: {
    ref: string; company: Vacancy["company"]; title: Vacancy["title"]; link: Vacancy["link"]; question: string;
    archived_applications?: string[];
  }[] = [];
  for (const keeper of wanted) {
    const found = match(keeper, candidates, companyOf, settled);
    if (!found) continue;
    const { ref, company, title, link } = keeper;
    if (found.kind === "ask") {
      const list = (candidates: typeof found.candidates) => candidates.map(({ app: { vacancy, status }, why }) =>
        `${shown(vacancy?.companyName)} / ${shown(vacancy?.title)} [${shown(status)}] ${shown(vacancy?.link)} (${why})`).join("; ");
      const shelved = found.candidates.filter((c) => c.isShelved);
      const lookalikes = found.candidates.filter((c) => !c.isShelved);
      const question = firstChars([
        ...(shelved.length ? [`This job was archived ${args.events ? "with no known application" : "(application history not checked)"}`
          + ` and is posted again - do you want it now? ${list(shelved)}`] : []),
        ...(lookalikes.length ? ["Possibly a duplicate of something already in the pipeline - "
          + `confirm before writing it: ${list(lookalikes)}`] : []),
      ].join(". "), 1000);
      const archived = shelved.flatMap(({ app }) => app.id ?? []);
      asked.push({ ref, company, title, link, question, ...(archived.length ? { archived_applications: archived } : {}) });
      continue;
    }
    const { app, matchedBy } = found;
    const reason = reasonFor(keeper, app, matchedBy);
    flipped.set(ref, reason);
    hits.push({
      ref,
      title,
      company,
      link,
      matched_by: matchedBy,
      already_tracked_as: {
        application_id: app.id,
        vacancy_id: app.vacancyId,
        status: app.status,
        title: app.vacancy?.title,
        company: app.vacancy?.companyName,
        link: app.vacancy?.link,
        updated_at: app.updatedAt,
      },
      new_reason: reason,
    });
  }

  const questions = new Map(asked.map((a) => [a.ref, a.question]));
  const judged = verdicts.map((v): Verdict => {
    const reason = flipped.get(v.ref);
    if (reason !== undefined) return { ...v, verdict: "NOT_INTERESTED", reason, was: v.verdict, duplicate: true };
    let question = questions.get(v.ref);
    if (question === undefined) return v;
    if (v.verdict === "UNDECIDED" && v.question) question = strip(`${firstChars(v.question, Math.max(0, 999 - charLength(question)))} ${question}`);
    return { ...v, verdict: "UNDECIDED", question, was: v.verdict, possible_duplicate: true };
  });
  const expanded = expandClusters(judged, batch.duplicates ?? []);
  const checked = [...judged, ...expanded];

  // Every verdict is final at this point - cluster expansion and the
  // pipeline flips above are both applied - so this is the one place that
  // can tell a suspected-duplicate group or a cross-company pair that turned
  // out to be all NOT_INTERESTED from one worth still asking about.
  const verdictByRef = new Map(checked.map((v) => [v.ref, v.verdict]));
  const suspected = batch.suspected_duplicates ?? [];
  const crossCompany = batch.same_job_different_company ?? [];
  const liveSuspected = suspected.filter((g) => isLiveGroup(g.refs, verdictByRef));
  const liveCrossCompany = crossCompany.filter((g) => isLiveGroup(g.pair, verdictByRef));

  if (args.out) {
    writeJson(args.out, checked);
    log(`${hits.length} of ${wanted.length} keepers were already in the pipeline -> ${args.out}\n`);
  }
  if (asked.length) {
    log(`${asked.length} keeper(s) look like something already tracked `
      + "and were set UNDECIDED - ask the candidate (ask_candidate):\n");
    for (const a of asked) log(`  ${a.ref}  ${shown(a.company)} / ${shown(a.title)}\n`);
  }
  const unread = args.events ? [] : asked.flatMap((a) => a.archived_applications ?? []);
  if (unread.length) {
    log("Before asking about the archived ones, call get_application_events with "
      + `applicationIds ${dumps(unread, { ascii: true })} (at most 100 a call, limit 100), save the answers `
      + "of every page as one JSON list and run this `match` again with --events <that file>.\n");
  }
  if (suspected.length || crossCompany.length) {
    log(`${suspected.length} suspected-duplicate group(s) -> `
      + `${liveSuspected.length} still live once NOT_INTERESTED-only `
      + `groups drop out; ${crossCompany.length} cross-company `
      + `pair(s) -> ${liveCrossCompany.length} still live. Report `
      + "only the live ones — the rest are jobs nobody wants either "
      + "way.\n");
  }
  print(json({
    checked_at: nowIso(),
    cluster_duplicates_expanded: expanded.length,
    keepers_checked: wanted.length,
    applications_searched: applications.length,
    duplicates_found: hits.length,
    possible_duplicates: asked.length,
    still_keepers: wanted.length - hits.length - asked.length,
    hits,
    ask_candidate: asked,
    suspected_duplicates_total: suspected.length,
    suspected_duplicates_live: liveSuspected.map(withFloats),
    same_job_different_company_total: crossCompany.length,
    same_job_different_company_live: liveCrossCompany.map(withFloats),
    verdicts: args.out ? `written to ${args.out}` : checked,
  }));
}

// --------------------------------------------------------------------------
// pipeline
// --------------------------------------------------------------------------

/**
 * Turn the candidate's own applications into a batch, for `cluster` to read.
 *
 * The same question as part 1, asked of a different pile. `cluster` finds one
 * job served twice by two boards; this finds one job sitting twice in the
 * pipeline — saved again a month after it was applied to, or applied to twice
 * through two spellings of one agency. Both are answered by the same code:
 * this command only supplies the batch.
 *
 * Nothing is written back. Flipping a status the candidate set themselves is
 * their call, not this script's, so the output is a report to act on.
 */
export async function pipeline(args: DescribeArgs & { applications: string[] }): Promise<void> {
  const byRef = new Map<string, Tracked>();
  for (const path of args.applications) {
    const payload = readJson<Application[] | { applications: Application[]; total?: unknown }>(path);
    const rows = Array.isArray(payload) ? payload : payload.applications;
    if (!Array.isArray(payload) && has(payload, "total") && payload.total !== rows.length) {
      exit(`${path}: get_my_applications reported total=${shown(payload.total)} but `
        + `this file only holds ${rows.length} records — it looks like a single `
        + "page (limit=100) was saved instead of the full result set. Fetch "
        + "every page (increase `limit` and/or page through with `page`) and "
        + "merge them into one file before running `pipeline`, or a duplicate "
        + "sitting past the first page will be missed silently.");
    }
    for (const app of rows) {
      const record = normaliseApplication(app);
      if (!byRef.has(record.ref)) byRef.set(record.ref, record); // the same record under two status queries
    }
  }

  const items = [...byRef.values()];
  const missing = await describeCandidates(items, args);
  const batch = {
    built_at: nowIso(),
    source: "pipeline",
    count: items.length,
    without_description: missing,
    items,
  };
  if (args.out) {
    writeJson(args.out, batch);
    log(`${items.length} applications -> ${args.out}, ${items.length - missing.length} with a description\n`);
  } else {
    print(json(batch));
  }
  if (missing.length) {
    // Never judged on title alone: a record with no description merges only
    // on an identical title, which is exactly the Company C case that is wrong.
    log("\nno description — read these with get_vacancy and pass "
      + "them back as --descriptions '{\"<vacancy id>\": \"...\"}':\n");
    for (const record of missing) log(`${missingLine(record)}\n`);
  }
}

// --------------------------------------------------------------------------
// companies
// --------------------------------------------------------------------------

type CompaniesArgs = {
  queue: string;
  pipeline: string;
  candidates: string | null;
  apply_targets: string | null;
  config: string | null;
  out: string | null;
};

/** Decide apply, ask or skip for every queued vacancy, given what the pipeline holds. */
export function companies(args: CompaniesArgs): void {
  const queue = flattenCandidates(readJson(args.queue)).applications.map(normaliseApplication);
  const queueRefs = new Set(queue.map((q) => q.ref));

  const batch = readJson<Batch>(args.pipeline);
  if (batch.source !== "pipeline" || !has(batch, "clustered_at")) {
    exit(`${args.pipeline}: expected the live pipeline after \`check.mts pipeline\` and \`check.mts cluster\`.`);
  }
  const found = pipelineGroups(batch);
  const absent = sortedText([...queueRefs].filter((ref) => !found.records.has(ref)));
  if (absent.length) {
    exit(`not in the pipeline batch, so nothing was compared against them: ${absent.join(", ")}`
      + ". Rebuild the pipeline batch after the queue was fetched.");
  }

  const pool = new Map(found.records);
  if (args.candidates) {
    const { applications, truncated } = flattenCandidates(readJson(args.candidates));
    refuseTruncated(truncated);
    for (const record of applications.map(normaliseApplication)) {
      if (!pool.has(record.ref)) pool.set(record.ref, record);
    }
  }
  for (const [ref, record] of pool) if (isGone(record)) pool.delete(ref);

  const targets = Object.entries(loadJsonArg(args.apply_targets) as Record<string, string | null>)
    .filter(([, url]) => url)
    .map(([id, url]): [string, string] => [`onetap:${id}`, linkKey(url)]);
  const market = {
    ...found,
    queueRefs,
    pool,
    targets: new Map(targets),
    policy: loadPolicy(args.config),
    companyOf: companyResolver([...pool.values()].map((r) => r.company)),
  };
  const decisions = queue.map((queued) => decide(queued, market));

  const counts = Object.fromEntries(
    Object.keys(STRICTNESS).map((action) => [action, decisions.filter((d) => d.action === action).length]),
  );
  const out = { checked_at: nowIso(), policy: market.policy, counts, decisions };
  if (args.out) {
    writeJson(args.out, out);
    log(`${decisions.length} queued -> ${Object.entries(counts).map(([a, n]) => `${n} ${a}`).join(", ")} -> ${args.out}\n`);
  }
  print(json(out));
}

// --------------------------------------------------------------------------
// the command line
// --------------------------------------------------------------------------

const describeOptions = (descriptionsHelp: string, cacheHelp: string): Option[] => [
  { flags: ["--descriptions"], help: descriptionsHelp },
  { flags: ["--cache"], help: cacheHelp },
  { flags: ["--workers"], type: "int", default: 6 },
  { flags: ["--no-fetch"], kind: "switch", help: "use only what --descriptions supplies" },
];

export const program: Program = {
  name: "check.mts",
  doc: DOC,
  commands: [
    command<DescribeArgs & { applications: string[] }>({
      name: "pipeline",
      help: "build a batch out of the candidate's own applications",
      options: [
        {
          flags: ["--applications"], kind: "many", required: true,
          help: "saved get_my_applications answers, one file per status",
        },
        ...describeOptions(
          "{\"<vacancy id>\": \"description\"}, inline or a file path, for postings with no public page — custom "
          + "vacancies, read with get_vacancy",
          "where to keep the fetched pages (default: pages/ beside --out)",
        ),
        { flags: ["-o", "--out"], help: "write the batch here" },
      ],
      run: pipeline,
    }),
    command<{ batch: string; out: string | null }>({
      name: "cluster",
      help: "collapse duplicates inside one batch",
      options: [
        { flags: ["--batch"], required: true, help: "a triage.mts batch" },
        { flags: ["-o", "--out"], help: "write the clustered batch here" },
      ],
      run: cluster,
    }),
    command<{ queue: string | null; verdicts: string | null; batch: string | null }>({
      name: "queries",
      help: "what to ask onetap for a verdicts file or an apply queue",
      oneOf: ["--verdicts", "--queue"],
      options: [
        { flags: ["--verdicts"] },
        { flags: ["--queue"], help: "the saved get_my_applications answer of an apply run's queue" },
        { flags: ["--batch"], help: "the triage.mts batch, for company and title" },
      ],
      run: queries,
    }),
    command<CompaniesArgs>({
      name: "companies",
      help: "what to do with each queued vacancy, given what the pipeline holds",
      options: [
        {
          flags: ["--queue"], required: true,
          help: "the saved get_my_applications answer of the apply queue (SAVED)",
        },
        {
          flags: ["--pipeline"], required: true,
          help: "the live pipeline batch after `pipeline` and `cluster`",
        },
        {
          flags: ["--candidates"],
          help: "the get_my_applications answers for `queries --queue`, keyed by query",
        },
        {
          flags: ["--apply-targets"],
          help: "{\"<vacancy id>\": \"<url the Apply link leads to>\"}, inline or a file path",
        },
        { flags: ["--config"], help: "apply-config.json, for the duplicateCheck policies" },
        { flags: ["-o", "--out"], help: "write the decisions here" },
      ],
      run: companies,
    }),
    command<MatchArgs>({
      name: "match",
      help: "flip keepers that are already in the pipeline",
      options: [
        { flags: ["--verdicts"], required: true },
        { flags: ["--candidates"], required: true, help: "the saved get_my_applications answers" },
        { flags: ["--batch"], help: "the triage.mts batch, for company, title and description" },
        {
          flags: ["--events"],
          help: "the saved get_application_events answers for the archived_applications of an earlier `match`: one that "
            + "was applied to or declined before it was archived is a duplicate, not a question",
        },
        ...describeOptions(
          "{\"<vacancy id>\": \"description\"}, inline or a file path, for tracked records with no readable page, "
          + "read with get_vacancy",
          "where to keep fetched pages (default: pages/ beside --out)",
        ),
        { flags: ["-o", "--out"], help: "write the patched verdicts here" },
      ],
      run: matchKeepers,
    }),
  ],
};

export const main = (argv: string[]): Promise<void> => runProgram(program, argv);

runIfMain(import.meta.url, main);
