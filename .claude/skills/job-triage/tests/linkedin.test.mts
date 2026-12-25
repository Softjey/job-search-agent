import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as dataDir from "../data-dir.mts";
import { daysBetween, isoDate, mustParseIso, now, plus, toIso, DAY, SECOND } from "../lib/dates.mts";
import { HttpError, NetworkError } from "../lib/http.mts";
import * as linkedin from "../sources/linkedin.mts";
import type { Filters } from "../sources/linkedin.mts";
import { capture, readJsonFile, tempDir, writeJsonFile } from "./helpers.mts";

const { io } = linkedin;
const REAL_IO = { ...io };

type CardFields = { id: number | string; title?: string; company?: string; location?: string };
const card = ({ id, title = "Dev", company = "Acme", location = "Warsaw" }: CardFields) => `
<li><div class="base-card relative" data-entity-urn="urn:li:jobPosting:${id}">
  <h3 class="base-search-card__title">${title}</h3>
  <h4 class="base-search-card__subtitle"><a href="/c/acme">${company}</a></h4>
  <span class="job-search-card__location">${location}</span>
  <time datetime="2026-10-01">1 day ago</time>
</div></li>
`;
const cards = (...ids: number[]) => ids.map((id) => card({ id })).join("");
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

describe("parseCards", () => {
  it("reads every card on a page", () => {
    const found = linkedin.parseCards(card({ id: 111, location: "Berlin" }) + card({ id: 222, title: "Ops", company: "Apex" }));
    expect(found.map((c) => c.job_id)).toEqual(["111", "222"]);
    expect(found[0]).toMatchObject({ title: "Dev", company: "Acme", location: "Berlin", posted_at: "2026-10-01" });
  });

  it("links to the canonical form, without tracking", () => {
    const [only] = linkedin.parseCards(card({ id: 333 }));
    expect(only?.link).toBe("https://www.linkedin.com/jobs/view/333");
    expect(linkedin.canonicalLink("333")).toBe(only?.link);
  });

  it("finds no cards on an empty page", () => {
    expect(linkedin.parseCards("<html></html>")).toEqual([]);
  });
});

describe("parsePosting", () => {
  const page = (description: string) => `
    <h1 class="top-card-layout__title topcard__title">R&amp;D  Engineer</h1>
    <a class="topcard__org-name-link x" href="https://www.linkedin.com/company/acme">Acme</a>
    <span class="topcard__flavor topcard__flavor--bullet"> Gdańsk </span>
    <div class="show-more-less-html__markup relative">${description}</div>
    <li class="description__job-criteria-item"><h3 class="description__job-criteria-subheader">Seniority level:</h3>
      <span class="description__job-criteria-text x">Associate</span></li>`;

  it("reads the posting, its criteria and its description as text", () => {
    const job = linkedin.parsePosting("7", page("<p>Hello&nbsp;<b>world</b></p><ul><li>One</li><li>20 000 - 25 000 z&#322;</li></ul>"));
    expect(job).toMatchObject({
      ok: true, title: "R&D Engineer", company: "Acme", company_link: "https://www.linkedin.com/company/acme",
      location: "Gdańsk", seniority: "Associate", employment_type: null, salary_text: null,
      description: "Hello world\n\n- One\n- 20 000 - 25 000 zł", salary_hints: ["- 20 000 - 25 000 zł"],
    });
  });

  it("is not ok without a description", () => {
    expect(linkedin.parsePosting("7", "<html></html>")).toMatchObject({ ok: false, description: null, salary_hints: [] });
    expect(linkedin.parsePosting("7", page("  ")).ok).toBe(false);
  });
});

describe("expandQueries", () => {
  const filters = (over: Partial<Filters> = {}): Filters => ({
    backend: "guest",
    defaults: { timePosted: ["r86400"], sortBy: "DD" },
    keywords: ["React", "Node.js"],
    locations: [
      { name: "remote", workplace: ["REMOTE"], geoId: "1" },
      { name: "berlin", workplace: ["ONSITE"], location: "Berlin, Germany" },
    ],
    ...over,
  });

  it("is the cross of keywords and locations", () => {
    const { queries, collapsed } = linkedin.expandQueries(filters());
    expect(queries).toHaveLength(4);
    expect(collapsed).toBe(0);
    expect(new Set(queries.map((q) => q.params.f_TPR))).toEqual(new Set(["r86400"]));
  });

  it("prefers a geoId to a location text", () => {
    const remote = linkedin.expandQueries(filters()).queries.find((q) => q.location_group === "remote");
    expect(remote?.params.geoId).toBe("1");
    expect(remote?.params).not.toHaveProperty("location");
  });

  it("collapses groups differing only by workplace into one request", () => {
    const { queries, collapsed } = linkedin.expandQueries(filters({
      locations: [{ name: "a", workplace: ["REMOTE"], geoId: "1" }, { name: "b", workplace: ["HYBRID"], geoId: "1" }],
    }));
    expect(queries).toHaveLength(2);
    expect(collapsed).toBe(2);
    expect(queries[0]?.expected_workplace).toEqual(["HYBRID", "REMOTE"]);
  });

  it("refuses a location with no target", () => {
    expect(() => linkedin.expandQueries(filters({ locations: [{ name: "nowhere", workplace: [] }] })))
      .toThrow("location group 'nowhere' has neither geoId nor location");
  });

  it("never sends the workplace to the guest backend", () => {
    expect(linkedin.expandQueries(filters()).queries.every((q) => !("f_WT" in q.params))).toBe(true);
  });
});

describe("salaryHints", () => {
  it("picks lines that look like pay", () => {
    expect(linkedin.salaryHints(
      "We are great.\nSalary: 20 000 - 25 000 PLN per month\nEUR 5000-6000 net\nBenefits: fruit",
    )).toEqual(["Salary: 20 000 - 25 000 PLN per month", "EUR 5000-6000 net"]);
  });

  it("reads hourly rates in other currencies", () => {
    expect(linkedin.salaryHints("Rate: 150 zł/h")).toEqual(["Rate: 150 zł/h"]);
    expect(linkedin.salaryHints("STAWKA: 150 ZŁ/H")).toEqual(["STAWKA: 150 ZŁ/H"]);
  });

  it("does not take a k inside a word for thousands", () => {
    expect(linkedin.salaryHints("over 2000 kółek\n2000 km")).toEqual([]);
    expect(linkedin.salaryHints("up to 200 k")).toEqual(["up to 200 k"]);
  });

  it("has no hints without a description", () => {
    expect(linkedin.salaryHints(null)).toEqual([]);
  });

  it("respects the limit and skips repeats", () => {
    const text = [...Array(3).fill("EUR 5000 per month"), ...range(10).map((n) => `USD ${n + 10}000 per year`)].join("\n");
    const hints = linkedin.salaryHints(text, 3);
    expect(hints).toHaveLength(3);
    expect(new Set(hints).size).toBe(3);
  });
});

// --------------------------------------------------------------------------
// `collect` end to end with the one HTTP request faked. The candidate's data
// lives in a temp folder; pauses between retries are recorded, not slept.
// --------------------------------------------------------------------------

const TPR_DAY = 86400;
let data: string;
let dir: string;
let ledgerPath: string;
let urls: string[];
let sleeps: number[];
let interruptOn: number | null; // URL count at which the run is "Ctrl-C'd"
let pages: Map<string, string>; // "keyword@start" -> search page HTML
let errors: Error[]; // what the next requests throw, in order
let offlineAfter: number | null; // URL count after which the network is gone...
let offlineCalls: number; // ...for this many requests
let interrupt: () => void;
let spawned: string[][];
let toolRuns: string[][];
let tools: string[];

const paramsOf = (url: string) => new URL(url).searchParams;
const isSearch = (url: string) => url.startsWith(linkedin.SEARCH_URL);
const tprs = (from = urls) => from.filter(isSearch).map((u) => paramsOf(u).get("f_TPR"));
const keywords = (from = urls) => from.filter(isSearch).map((u) => paramsOf(u).get("keywords"));

beforeEach(() => {
  data = tempDir();
  dir = join(data, "cache", "linkedin-collect");
  ledgerPath = join(data, "linkedin", "ledger.json");
  mkdirSync(join(data, "linkedin"));
  writeJsonFile(join(data, "linkedin", "filters.json"), {
    backend: "guest",
    defaults: { timePosted: ["r2592000"], sortBy: "DD" },
    keywords: ["React", "Node.js"],
    locations: [{ name: "pl", workplace: ["REMOTE"], geoId: "1" }],
  });
  [urls, sleeps, errors, spawned, toolRuns, tools] = [[], [], [], [], [], []];
  pages = new Map();
  interruptOn = offlineAfter = null;
  offlineCalls = 0;
  interrupt = () => {};
  linkedin.cooldown.until = 0;
  vi.stubEnv(dataDir.ENV_VAR, data);
  Object.assign(io, {
    request: async (url: string) => {
      urls.push(url);
      if (interruptOn !== null && urls.length >= interruptOn) interrupt();
      if (offlineAfter !== null && urls.length > offlineAfter && offlineCalls) {
        offlineCalls -= 1;
        throw new NetworkError("getaddrinfo ENOTFOUND www.linkedin.com");
      }
      const error = errors.shift();
      if (error) throw error;
      // A description: the posting is gone.
      if (!isSearch(url)) throw new HttpError(404, "Not Found");
      // An empty page, unless the test laid one out: the query is done at once.
      return pages.get(`${paramsOf(url).get("keywords")}@${paramsOf(url).get("start")}`) ?? "";
    },
    sleep: async (seconds: number) => {
      sleeps.push(seconds);
      linkedin.cooldown.until = 0;
    },
    polite: async () => {},
    onSignal: (_: string, handler: () => void) => void (interrupt = handler),
    spawnDetached: (cmd: string[]) => (spawned.push(cmd), 4242),
    runTool: (cmd: string[]) => void toolRuns.push(cmd),
    isOnPath: (name: string) => tools.includes(name),
  } satisfies typeof io);
});
afterEach(() => {
  Object.assign(io, REAL_IO);
  vi.unstubAllEnvs();
});

const cli = (...argv: string[]) => capture(() => linkedin.main(argv));

async function collect(...flags: string[]) {
  const { out, err, code } = await cli("collect", "--foreground", ...flags);
  return { summary: out.startsWith("{") ? JSON.parse(out) : null, out, err, code };
}

const daysAgo = (days: number) => plus(now(), -days * DAY);

function judged(...ago: number[]) {
  writeJsonFile(ledgerPath, {
    jobs: Object.fromEntries(ago.map((d, i) => [i, {
      job_id: String(i), verdict: "NOT_INTERESTED", judged_at: toIso(daysAgo(d)),
    }])),
  });
}

function judgedIds(...ids: number[]) {
  writeJsonFile(ledgerPath, {
    jobs: Object.fromEntries(ids.map((id) => [id, { job_id: String(id), verdict: "NOT_INTERESTED", judged_at: toIso(now()) }])),
  });
}

describe("the ledger", () => {
  it("is not read without a data folder", () => {
    vi.stubEnv(dataDir.ENV_VAR, "/nowhere");
    expect(() => linkedin.loadLedger()).toThrow("No data repo found at /nowhere");
  });

  it("takes verdicts, sorted, and counts what is new", async () => {
    judgedIds(9);
    const file = join(data, "verdicts.json");
    writeJsonFile(file, { verdicts: [
      { job_id: 10, verdict: "SAVED", title: "Zażółć", judged_at: "2026-10-01T00:00:00+00:00" },
      { job_id: "9", verdict: "NOT_INTERESTED", reason: "Gate 1" },
    ] });
    const { out, err } = await cli("record", file);
    expect(JSON.parse(out)).toEqual({ added: 1, updated: 1, total: 2 });
    expect(err).toBe("ledger: +1 new, 1 updated, 2 total\n");
    const text = readFileSync(ledgerPath, "utf8");
    expect(text.indexOf('"10"')).toBeLessThan(text.indexOf('"9"'));
    expect(text).toContain('"title": "Zażółć"');
    const summary = await cli("ledger");
    expect(JSON.parse(summary.out)).toMatchObject({ total: 2, by_verdict: { SAVED: 1, NOT_INTERESTED: 1 } });
    expect(JSON.parse((await cli("ledger", "--saved")).out)).toHaveLength(1);
  });

  it("is left alone when a verdict has no job id", async () => {
    const file = join(data, "verdicts.json");
    writeJsonFile(file, [{ verdict: "SAVED" }]);
    await expect(cli("record", file)).rejects.toThrow("job_id");
    expect(existsSync(ledgerPath)).toBe(false);
  });
});

describe("search", () => {
  it("lists the unjudged postings, newest first, with the queries that found them", async () => {
    judgedIds(1);
    pages.set("React@0", cards(1, 2) + card({ id: 3 }).replace("2026-10-01", "2026-10-05"));
    pages.set("Node.js@0", cards(2));
    const { out, code } = await cli("search", "--since-days", "3000");
    expect(code).toBe(0);
    const result = JSON.parse(out);
    expect(result).toMatchObject({ total_seen: 3, already_judged: 1, new_count: 2, new_per_location_group: { pl: 2 } });
    expect(result.new.map((c: { job_id: string }) => c.job_id)).toEqual(["3", "2"]);
    expect(result.new[1].queries).toEqual(["pl/React", "pl/Node.js"]);
  });

  it("drops cards older than the cutoff", async () => {
    pages.set("React@0", card({ id: 1 }).replace("2026-10-01", isoDate(daysAgo(2))) + card({ id: 2 }).replace("2026-10-01", isoDate(daysAgo(3))));
    const result = JSON.parse((await cli("search", "--max-age-days", "2")).out);
    expect(result.new.map((c: { job_id: string }) => c.job_id)).toEqual(["1"]);
    expect(result.dropped_as_stale).toBe(1);
  });

  it("expands without calling LinkedIn on a dry run", async () => {
    const result = JSON.parse((await cli("search", "--dry-run", "--keyword", "React")).out);
    expect(urls).toEqual([]);
    expect(result).toMatchObject({ queries: 1, pages_per_query: "to the end" });
    const capped = JSON.parse((await cli("search", "--dry-run", "--max-pages", "2")).out);
    expect(capped).toMatchObject({ estimated_requests: 4, pages_per_query: { "pl/React": 2, "pl/Node.js": 2 } });
  });

  it("stops after two pages of repeats", async () => {
    for (const start of [0, 10, 20, 30]) pages.set(`React@${start}`, cards(...range(10)));
    await cli("search", "--keyword", "React");
    expect(urls.map((u) => paramsOf(u).get("start"))).toEqual(["0", "10", "20"]);
  });
});

describe("fetch", () => {
  it("fetches in input order and says which postings are gone", async () => {
    const from = join(data, "search.json");
    writeJsonFile(from, { new: [{ job_id: "5", posted_at: "2026-10-01" }, { job_id: "6" }] });
    const { out, err } = await cli("fetch", "7", "5", "--from-search", from, "--workers", "3");
    const result = JSON.parse(out);
    expect(result).toMatchObject({ requested: 3, workers: 3, ok: 0, failed: 3 });
    expect(result.jobs.map((j: { job_id: string }) => j.job_id)).toEqual(["7", "5", "6"]);
    expect(result.jobs[1]).toMatchObject({ posted_at: "2026-10-01", error: "gone (404) — posting removed or closed" });
    expect(err).toContain("[3/3 100%]");
  });

  it("never runs more workers than the cap", async () => {
    let running = 0;
    let most = 0;
    io.request = async () => {
      most = Math.max(most, ++running);
      await new Promise((done) => setTimeout(done, 1));
      running -= 1;
      throw new HttpError(404, "Not Found");
    };
    await cli("fetch", ...range(40).map(String), "--workers", "99");
    expect(most).toBe(4);
  });

  it("holds every worker back after a 429", async () => {
    let clock = 0;
    const waits: number[] = [];
    io.sleep = async (seconds) => {
      waits.push(seconds);
      clock += seconds;
      if (clock >= 2) linkedin.cooldown.until = 0;
    };
    errors = [new HttpError(429, "Too Many")];
    await cli("fetch", "1", "2", "3", "--workers", "1");
    expect(waits[0]).toBe(2);
    linkedin.cooldown.until = performance.now() / 1000 + 5;
    clock = 0;
    waits.length = 0;
    await cli("fetch", "4");
    expect(waits[0]).toBeGreaterThan(4);
  });
});

describe("sync-filters", () => {
  const source = {
    keywords: ["React", "Vue", "React"],
    datePosted: "LAST_7_DAYS",
    remoteWorkplace: { countries: [{ name: "Poland" }] },
    hybridWorkplace: { cities: [{ name: "Gdańsk", asciiName: "Gdansk" }, { name: "Warsaw" }] },
    onsiteWorkplace: { enabled: false, cities: [{ name: "Berlin" }] },
  };
  const sync = async (...flags: string[]) => {
    const path = join(data, "linkedin", "filters.json");
    writeJsonFile(path, {
      ...readJsonFile(path), geo_ids: { _comment: "x", Poland: "105" }, exclude_keywords: { vue: "noise" }, default_country: "Poland",
    });
    const from = join(data, "onetap.json");
    writeJsonFile(from, source);
    const before = readFileSync(path, "utf8");
    const { out } = await cli("sync-filters", from, ...flags);
    return { report: JSON.parse(out), before, after: readFileSync(path, "utf8") };
  };

  it("rebuilds keywords, places and the window from onetap", async () => {
    const { report, after } = await sync();
    expect(JSON.parse(after)).toMatchObject({
      keywords: ["React"],
      defaults: { timePosted: ["r604800"] },
      locations: [
        { name: "remote-poland", label: "Poland (remote)", workplace: ["REMOTE"], geoId: "105" },
        { name: "gdansk", label: "Gdańsk", workplace: ["HYBRID"], location: "Gdansk, Poland" },
        { name: "warsaw", workplace: ["HYBRID"], location: "Warsaw, Poland" },
      ],
    });
    expect(report.keywords).toEqual({ before: 2, after: 1, value: ["React"], excluded: ["Vue"] });
    expect(report.written_to).toContain("filters.json");
  });

  it("writes nothing on a dry run", async () => {
    const { report, before, after } = await sync("--dry-run");
    expect(report.dry_run).toBe(true);
    expect(after).toBe(before);
  });
});

describe("the window of a collect", () => {
  // Which f_TPR each query sends LinkedIn, what is warned about, what the checkpoint keeps.
  let out: string;
  beforeEach(() => void (out = join(data, "out.json")));
  const run = (...flags: string[]) => collect("-o", out, ...flags);

  it("is one day wider at LinkedIn with --max-age-days", async () => {
    expect((await run("--max-age-days", "7")).code).toBe(0);
    expect(tprs()).toEqual(Array(2).fill(`r${8 * TPR_DAY}`));
  });

  it("is exact in seconds with --since-days", async () => {
    await run("--since-days", "2.5");
    expect(tprs()).toEqual(Array(2).fill(`r${2.5 * TPR_DAY}`));
  });

  it("comes from --since-days when both are given", async () => {
    const { summary } = await run("--since-days", "2", "--max-age-days", "7");
    expect(tprs()).toEqual(Array(2).fill(`r${2 * TPR_DAY}`));
    expect(daysBetween(mustParseIso(summary.window.cutoff), now())).toBe(7);
  });

  it("runs since the last run with no flag", async () => {
    judged(10, 3, 5);
    await run();
    expect(tprs()).toEqual(Array(2).fill(`r${4 * TPR_DAY}`));
  });

  it("is capped at the configured one by default", async () => {
    judged(60);
    const { summary, err, code } = await run();
    expect(code).toBe(0);
    expect(tprs()).toEqual(Array(2).fill("r2592000"));
    expect(summary.window_gap).toMatchObject({ from: isoDate(daysAgo(60)), to: isoDate(daysAgo(30)) });
    expect(err).toContain("WARNING");
  });

  it("is the configured one with an empty ledger", async () => {
    const { summary } = await run();
    expect(tprs()).toEqual(Array(2).fill("r2592000"));
    expect(summary.window_gap).toBeNull();
  });

  it("warns and goes on when it is shorter than the time since the last run", async () => {
    judged(10);
    const { summary, err, code } = await run("--max-age-days", "3");
    expect(code).toBe(0);
    expect(summary.complete).toBe(true);
    const { from, to } = summary.window_gap;
    expect([from, to]).toEqual([isoDate(daysAgo(10)), isoDate(daysAgo(4))]);
    expect(err).toContain("WARNING");
    expect(err).toContain(from);
    expect(err).toContain(to);
  });

  it("has no gap when it reaches back to the last run", async () => {
    judged(3);
    const { summary, err } = await run("--max-age-days", "3");
    expect(summary.window_gap).toBeNull();
    expect(err).not.toContain("WARNING: the window");
  });

  it("stays the one a resumed run started with", async () => {
    judged(3);
    interruptOn = 1;
    expect((await run()).code).toBe(130);
    expect(tprs()).toEqual([`r${4 * TPR_DAY}`]);
    judged(3, 0); // a snapshot was judged in between
    interruptOn = null;
    const { summary, code } = await run();
    expect(code).toBe(0);
    expect(summary.complete).toBe(true);
    expect(tprs()).toEqual(Array(urls.length).fill(`r${4 * TPR_DAY}`));
  });

  it("can be narrowed on resume, keeping what was searched", async () => {
    pages.set("Node.js@0", cards(...range(10)));
    interruptOn = 3; // stopped on Node.js's second page
    expect((await run("--since-days", "7")).code).toBe(130);
    expect(keywords()).toEqual(["React", "Node.js", "Node.js"]);
    expect(tprs()).toEqual(Array(3).fill(`r${7 * TPR_DAY}`));
    interruptOn = null;
    const before = urls.length;
    const { summary, code } = await run("--since-days", "1");
    expect(code).toBe(0);
    const rest = urls.slice(before).filter(isSearch);
    // React is not searched again; Node.js carries on from its page, in
    // the new window, with the cards it already held.
    expect(keywords(rest)).toEqual(["Node.js"]);
    expect(tprs(rest)).toEqual([`r${TPR_DAY}`]);
    expect(paramsOf(rest[0] ?? "").get("start")).toBe("10");
    expect(summary).toMatchObject({ queries_done: 2, total_seen: 10 });
  });
});

describe("the days already collected", () => {
  // A posting the ledger knows (id 0, from `judged`): the search is not empty, and nothing is left to judge.
  beforeEach(() => pages.set("Node.js@0", cards(0)));

  const collectedPath = () => join(data, "linkedin", "collected.json");
  const summary = async () => JSON.parse((await cli("ledger")).out);
  const recordNow = async (id: number) => {
    const entry = join(data, "entry.json");
    writeJsonFile(entry, [{ job_id: String(id), verdict: "NOT_INTERESTED" }]);
    expect((await cli("record", entry)).code).toBe(0);
  };
  const postedToday = (id: number) => cards(id).replace("2026-10-01", isoDate(now()));
  const DAYS = (n: number) => `r${(n + 1) * TPR_DAY}`;

  it("do not grow when a posting is judged after a run with a short window", async () => {
    judged(10);
    pages.set("React@0", postedToday(101));
    await collect("--since-days", "2");
    await recordNow(101);
    const { default_window, uncollected } = await summary();
    expect(uncollected).toEqual([{ from: isoDate(daysAgo(10)), to: isoDate(daysAgo(2)) }]);
    expect(default_window.f_TPR).toBe(DAYS(10));
    expect((await collect()).summary.window_gap).toBeNull();
    expect(tprs().at(-1)).toBe(DAYS(10));
    // The default run closed the gap, so the one after it is short again.
    expect((await summary()).uncollected).toEqual([]);
    await collect();
    expect(tprs().at(-1)).toBe(DAYS(0));
  });

  it("do not grow when a posting is judged on its own", async () => {
    judged(5);
    await collect();
    const saved = readJsonFile(collectedPath());
    writeJsonFile(collectedPath(), { ...saved, through: toIso(daysAgo(4)) });
    await recordNow(500);
    expect((await summary()).default_window.f_TPR).toBe(DAYS(4));
  });

  it.each([["with a ledger", 6], ["with an empty ledger", null]])(
    "do not grow with a run stopped early, partly judged and replaced, %s", async (_, days) => {
      if (days) judged(days);
      pages.set("React@0", postedToday(101));
      interruptOn = 4; // React is done, Node.js is not
      expect((await collect()).code).toBe(130);
      await recordNow(101);
      interruptOn = null;
      const before = urls.length;
      expect((await collect("--fresh")).code).toBe(0);
      expect(new Set(tprs(urls.slice(before)))).toEqual(new Set([days ? DAYS(days) : "r2592000"]));
    },
  );

  it.each([["--keyword", "React"], ["--max-pages", "1"]])("do not grow with a run over a part: %s %s", async (...flags) => {
    judged(10);
    await collect(...flags);
    await collect();
    expect(tprs().at(-1)).toBe(DAYS(10));
  });

  it.each([["unjudged", false], ["partly judged", true]])("do not grow when a finished run is thrown away %s", async (_, isPartlyJudged) => {
    judged(10);
    pages.set("React@0", postedToday(101) + postedToday(102));
    await collect();
    if (isPartlyJudged) await recordNow(101);
    await collect("--fresh");
    expect(tprs().at(-1)).toBe(DAYS(10));
  });

  it.each([["unjudged", false], ["partly judged", true]])("do not grow when the cache of a finished run is deleted %s", async (_, isPartlyJudged) => {
    judged(10);
    pages.set("React@0", postedToday(101) + postedToday(102));
    await collect();
    if (isPartlyJudged) await recordNow(101);
    rmSync(dir, { recursive: true });
    expect((await summary()).default_window.f_TPR).toBe(DAYS(10));
    await collect();
    expect(tprs().at(-1)).toBe(DAYS(10));
  });

  it("stay collected when the cache is deleted after every posting was judged", async () => {
    judged(10);
    pages.set("React@0", postedToday(101));
    await collect();
    await recordNow(101);
    rmSync(dir, { recursive: true });
    expect((await summary()).default_window.f_TPR).toBe(DAYS(0));
  });

  it("do not bring back a dismissed gap when the cache is deleted", async () => {
    judged(60);
    await collect();
    pages.set("React@0", postedToday(101));
    await collect();
    await cli("dismiss-gaps");
    rmSync(dir, { recursive: true });
    expect((await summary()).uncollected).toEqual([]);
  });

  it("do not grow when every search comes back empty", async () => {
    judged(10);
    pages.clear();
    expect((await collect()).err).toContain("WARNING: every search came back empty");
    await collect();
    expect(tprs().at(-1)).toBe(DAYS(10));
  });

  it("leave the gap of a run over a part in its own status", async () => {
    judged(10);
    await collect("--keyword", "React", "--since-days", "1");
    expect((await cli("collect-status")).out).toContain("WARNING");
  });

  it("are never guessed when the file is damaged", async () => {
    writeFileSync(collectedPath(), "{");
    expect((await cli("ledger")).code).toContain(`${collectedPath()} is not valid JSON`);
  });

  it("reach only as far back as a resumed run really searched", async () => {
    judged(4);
    interruptOn = 1;
    await collect();
    interruptOn = null;
    // Resumed three days later: LinkedIn counts the window back from now.
    const state = readJsonFile(join(dir, "state.json"));
    const early = toIso(daysAgo(3));
    writeJsonFile(join(dir, "state.json"), { ...state, window: { ...state.window, f_TPR: `r${2 * TPR_DAY}` }, started_at: early });
    await collect();
    // Everything after the start of that run is still to come, and so is the day before it.
    const { uncollected, collected_through, default_window } = await summary();
    expect(collected_through).toBe(early);
    expect(uncollected).toEqual([{ from: isoDate(daysAgo(4)), to: isoDate(daysAgo(3)) }]);
    expect(default_window.f_TPR).toBe(DAYS(4));
  });

  it("keep a gap no default run can reach in sight until it is dismissed", async () => {
    judged(60);
    await collect();
    const gap = { from: isoDate(daysAgo(60)), to: isoDate(daysAgo(30)) };
    expect((await summary()).uncollected).toEqual([gap]);
    // The next default run does not sweep the whole month again for it.
    const { err } = await collect();
    expect(tprs().at(-1)).toBe(DAYS(0));
    expect(err).not.toContain("WARNING");
    expect((await cli("collect-status")).out).toContain(`postings dated ${gap.from} to ${gap.to} are not collected`);

    expect((await cli("dismiss-gaps")).code).toBe(0);
    expect((await summary()).uncollected).toEqual([]);
    expect((await cli("collect-status")).out).not.toContain("WARNING");
  });

  it("close such a gap with a run wide enough", async () => {
    judged(60);
    await collect();
    await collect("--max-age-days", "61");
    expect((await summary()).uncollected).toEqual([]);
  });
});

describe("a collect run", () => {
  // In its own folder of the data repo: one at a time, carried on with the flags it
  // started with, network outages waited out, every ending recorded in status.json.
  const statusFile = () => readJsonFile(join(dir, "status.json"));
  const write = (name: string, content: unknown) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), typeof content === "string" ? content : JSON.stringify(content));
  };
  const status = async () => {
    const text = await cli("collect-status");
    expect(text.code).toBe(0);
    return { report: JSON.parse((await cli("collect-status", "--json")).out), text: text.out };
  };
  const interrupted = async () => {
    interruptOn = 1;
    expect((await collect("--keyword", "React", "--since-days", "7")).code).toBe(130);
    interruptOn = null;
    expect(statusFile().reason).toBe("stopped");
    return urls.length;
  };
  const finished = async () => {
    pages.set("React@0", cards(101, 102));
    const { summary, code } = await collect();
    expect(code).toBe(0);
    expect(summary.new_count).toBe(2);
    return urls.length;
  };

  it("lives in the cache folder of the data repo", async () => {
    const { summary, code } = await collect();
    expect(code).toBe(0);
    expect(summary.out).toBe(join(dir, "linkedin.json"));
    for (const name of ["linkedin.json", "state.json", "jobs.jsonl", "status.json"]) {
      expect(existsSync(join(dir, name)), name).toBe(true);
    }
    expect(statusFile()).toMatchObject({ reason: "done", exit_code: 0, pid: process.pid });
    expect(statusFile().ended_at).toBeTruthy();
  });

  it("is not started twice while it lives", async () => {
    write("status.json", { pid: process.pid, flags: {}, started_at: toIso(now()) });
    const { out, err, code } = await collect("--keyword", "React");
    expect(code).toBe(0);
    expect(urls).toEqual([]);
    expect(err).toContain("already running");
    expect(out).toContain("running (pid");
    // Detached, the same: nothing is spawned.
    expect((await cli("collect")).code).toBe(0);
    expect(spawned).toEqual([]);
  });

  describe("interrupted", () => {
    it("is carried on with the flags it started with", async () => {
      const before = await interrupted();
      const { summary, code } = await collect();
      expect(code).toBe(0);
      expect(summary.complete).toBe(true);
      // Only React, cut off on its first page: Node.js was never asked for.
      expect(keywords(urls.slice(before))).toEqual(["React"]);
      expect(summary.queries_total).toBe(1);
      expect(statusFile().flags.keyword).toEqual(["React"]);
    });

    it("refuses other flags and shows the way out", async () => {
      const before = await interrupted();
      const { code } = await collect("--keyword", "Node.js");
      expect(code).toEqual(expect.stringContaining("--fresh"));
      expect(code).toEqual(expect.stringContaining("--keyword React --since-days 7."));
      expect(urls).toHaveLength(before);
    });

    it("is carried on by the same flags again", async () => {
      await interrupted();
      expect((await collect("--keyword", "React")).code).toBe(0);
    });

    it("is cut down by a narrower --since-days", async () => {
      pages.set("React@0", cards(...range(10)));
      interruptOn = 2;
      expect((await collect("--keyword", "React", "--since-days", "7")).code).toBe(130);
      interruptOn = null;
      const before = urls.length;
      expect((await collect("--since-days", "1")).code).toBe(0);
      expect(keywords(urls.slice(before))).toEqual(["React"]);
      expect(tprs(urls.slice(before))).toEqual([`r${TPR_DAY}`]);
      expect(statusFile().flags.since_days).toBe(1);
      expect(readFileSync(join(dir, "status.json"), "utf8")).toContain('"since_days": 1.0');
    });

    it("is thrown away by --fresh", async () => {
      const before = await interrupted();
      const { summary, code } = await collect("--fresh");
      expect(code).toBe(0);
      expect(keywords(urls.slice(before))).toEqual(["React", "Node.js"]);
      expect(summary.queries_total).toBe(2);
    });

    it("ends at once on a second Ctrl-C, and still holds what it had", async () => {
      pages.set("React@0", cards(1, 2));
      const answer = io.request;
      io.request = (url) => {
        if (urls.length < 2) return answer(url);
        urls.push(url);
        interrupt();
        interrupt();
        return new Promise(() => {}); // a request that never lands
      };
      const { summary, err, code } = await collect();
      expect(code).toBe(130);
      expect(summary).toBeNull();
      expect(err).toContain("stopped by hand");
      expect(statusFile().reason).toBe("stopped");
      expect(readJsonFile(join(dir, "state.json"))).toMatchObject({ complete: false, searched: ["pl/React"], new: ["1", "2"] });
    });
  });

  it("is not thrown away when it finished and is not yet judged", async () => {
    const before = await finished();
    const refused = await collect();
    expect(refused.code).toEqual(expect.stringContaining("2 postings not yet judged"));
    expect(refused.code).toEqual(expect.stringContaining("--fresh"));
    expect(urls).toHaveLength(before);
    expect((await collect("--fresh")).code).toBe(0);
    expect(urls.length).toBeGreaterThan(before);
  });

  it("is cleared once finished and judged, its log kept once", async () => {
    await finished();
    judgedIds(101, 102);
    write("collect.log", "last run\n");
    write("collect.log.1", "the run before\n");
    pages.clear();
    const { summary, code } = await collect();
    expect(code).toBe(0);
    expect(summary.new_count).toBe(0);
    expect(readFileSync(join(dir, "collect.log.1"), "utf8")).toBe("last run\n");
    expect(existsSync(join(dir, "collect.log"))).toBe(false);
  });

  it("resumes a checkpoint the Python version wrote", async () => {
    write("status.json", '{"pid": 1, "started_at": "2026-12-12T10:00:00.123456+00:00", "flags": {"query": null, '
      + '"location": null, "keyword": ["React"], "max_age_days": null, "max_pages": null, "since_days": 7.0}, "workers": 2, '
      + '"detached": true, "sleep_guard": "caffeinate", "queries_done_at_start": 0, '
      + '"ended_at": "2026-12-12T10:05:00.654321+00:00", "exit_code": 75, "reason": "no_network", "detail": "x"}');
    const seen = { job_id: "5", link: "l", title: "T", company: "C", location: "L", posted_at: "2026-10-01" };
    write("state.json", {
      fingerprint: { queries: ["pl/React"], max_age_days: null, max_pages: null },
      started_at: "2026-12-12T10:00:00.123456+00:00", complete: false, searched: [],
      current: { name: "pl/React", start: 20, stalled: 0, found: { 5: seen } }, seen: {}, new: [],
      tally: { already_judged: 0, stale: 0 },
      window: { origin: "--since-days 7", f_TPR: "r604800", cutoff: null, last_run: null, gap: null },
    });
    write("jobs.jsonl", '{"job_id": "5", "link": "l", "ok": true, "description": "d"}\n{"job_id": "6", "li');
    const { summary, code, err } = await collect();
    expect(code).toBe(0);
    expect(err).toContain("(resuming at start=20)");
    expect(paramsOf(urls[0] ?? "").get("start")).toBe("20");
    expect(urls).toHaveLength(1); // posting 5 is already fetched
    expect(summary).toMatchObject({ new_count: 1, ok: 1 });
  });

  describe("and the network", () => {
    it("waits out a short outage and loses nothing", async () => {
      pages.set("React@0", cards(1, 2));
      [offlineAfter, offlineCalls] = [1, 3];
      const { summary, code } = await collect();
      expect(code).toBe(0);
      expect(summary).toMatchObject({ complete: true, new_count: 2 });
      expect(sleeps).toEqual([5, 10, 20]);
      expect(keywords().filter((k) => k === "Node.js")).toHaveLength(1);
    });

    it("stops cleanly on a long outage and carries on later", async () => {
      pages.set("React@0", cards(1, 2));
      [offlineAfter, offlineCalls] = [3, 1000]; // after React's fetches
      const stopped = await collect();
      expect(stopped.code).toBe(75);
      expect(stopped.summary).toMatchObject({ complete: false, reason: "no_network" });
      expect(sleeps.reduce((a, b) => a + b, 0)).toBe(linkedin.NETWORK_WAIT_LIMIT);
      expect(statusFile().reason).toBe("no_network");
      expect(statusFile().detail).toContain("no network");
      offlineCalls = 0;
      const before = urls.length;
      const { summary, code } = await collect();
      expect(code).toBe(0);
      expect(summary).toMatchObject({ complete: true, new_count: 2 });
      expect(keywords(urls.slice(before))).toEqual(["Node.js"]);
    });

    it("stops cleanly when the outage begins during the fetches", async () => {
      pages.set("React@0", cards(1, 2, 3));
      [offlineAfter, offlineCalls] = [2, 1000];
      const { summary, code } = await collect("--workers", "2");
      expect(code).toBe(75);
      expect(summary).toMatchObject({ complete: false, reason: "no_network", new_count: 3 });
      expect(summary.not_yet_fetched).toBeGreaterThan(0);
    });

    it("does not take an HTTP answer for a network error", async () => {
      errors = [new HttpError(429, "Too Many")];
      const { err, code } = await collect();
      expect(code).toBe(0);
      expect(sleeps).toEqual([2]);
      expect(err).toContain("http 429");
    });

    it("fails on an HTTP error that persists, and records it", async () => {
      errors = range(4).map(() => new HttpError(500, "Oops"));
      const { err, code } = await collect();
      expect(code).toBe(1);
      expect(sleeps).toEqual([2, 4, 8]);
      expect(err).toContain("HTTPError: HTTP Error 500: Oops\n    at ");
      expect(statusFile()).toMatchObject({ reason: "crashed", exit_code: 1, detail: "HTTPError: HTTP Error 500: Oops" });
    });
  });

  describe("in collect-status", () => {
    it("is absent when there is none", async () => {
      const { report, text } = await status();
      expect(report.state).toBe("none");
      expect(report.next[0].command).toMatch(/triage\.(py|mts) collect --source linkedin/);
      expect(text).toContain("no run");
    });

    it("shows how far a running one got", async () => {
      write("state.json", {
        fingerprint: { queries: ["a", "b", "c"] }, searched: ["a"], current: { name: "b" }, new: ["1", "2"],
      });
      write("status.json", {
        pid: process.pid, started_at: toIso(plus(now(), -600 * SECOND)), queries_done_at_start: 0, detached: true, sleep_guard: null,
      });
      const { report, text } = await status();
      expect(report).toMatchObject({ state: "running", queries_done: 1, queries_total: 3, current_query: "b", new_postings: 2 });
      expect(Math.abs(report.eta_seconds - 1200)).toBeLessThanOrEqual(5);
      expect(report.next.at(-1).command).toContain("kill -INT");
      expect(text).toContain("1/3, at b");
      expect(text).toContain("to go");
      expect(text).toContain("no sleep guard");
    });

    it("says what is left to judge of a finished one", async () => {
      await finished();
      let { report } = await status();
      expect(report).toMatchObject({ state: "done", unjudged: 2 });
      expect(report.next[0].command).toContain("batch --linkedin");
      judgedIds(101, 102);
      ({ report } = await status());
      expect(report.unjudged).toBe(0);
      expect(report.next[0].command).toContain("collect --source linkedin");
    });

    it("shows a stopped one and both ways on", async () => {
      await interrupted();
      const { report, text } = await status();
      expect(report).toMatchObject({ state: "stopped", reason: "stopped by hand" });
      expect(report.next.map((s: { command: string }) => s.command.endsWith("--fresh"))).toEqual([false, true]);
      expect(text).toContain("window:");
    });

    it("shows one that lost the network", async () => {
      [offlineAfter, offlineCalls] = [0, 1000];
      await collect();
      const { report, text } = await status();
      expect(report.state).toBe("no_network");
      expect(report.log_tail).toBeNull();
      expect(text).toContain("no network");
    });

    it("shows the end of the log of a crashed one", async () => {
      errors = range(4).map(() => new HttpError(500, "Oops"));
      await collect();
      write("collect.log", `${range(40).map((i) => `line ${i}\n`).join("")}HTTPError: HTTP Error 500: Oops\n`);
      const { report, text } = await status();
      expect(report.state).toBe("crashed");
      expect(report.log_tail).toHaveLength(linkedin.LOG_TAIL);
      expect(report.log_tail.at(-1)).toBe("HTTPError: HTTP Error 500: Oops");
      expect(text).toContain("HTTP Error 500");
    });

    it("notices that the process vanished", async () => {
      const { pid } = spawnSync(process.execPath, ["-e", ""]);
      write("status.json", { pid, started_at: toIso(now()) });
      const { report, text } = await status();
      expect(report.state).toBe("vanished");
      expect(text).toContain("process is gone");
      expect(report.next[0].do).toContain("carry it on");
    });

    it("reports a window gap", async () => {
      judged(60);
      pages.set("React@0", cards(0));
      await collect();
      const { report, text } = await status();
      expect(report.uncollected).toHaveLength(1);
      expect(text).toContain("WARNING");
    });
  });

  describe("detached", () => {
    const detach = async (...flags: string[]) => {
      const { out, err, code } = await cli("collect", ...flags);
      expect(code).toBe(0);
      expect(spawned).toHaveLength(1);
      return { cmd: spawned[0] ?? [], out: JSON.parse(out), err };
    };
    const valueOf = (cmd: string[], flag: string) => cmd[cmd.indexOf(flag) + 1];

    it("is spawned awake and recorded", async () => {
      tools = ["caffeinate"];
      const { cmd, out } = await detach("--workers", "2");
      expect(cmd.slice(0, 2)).toEqual(["caffeinate", "-i"]);
      expect(cmd).toEqual(expect.arrayContaining(["--foreground", "--child"]));
      expect(valueOf(cmd, "--workers")).toBe("2");
      expect(urls).toEqual([]);
      expect(statusFile()).toMatchObject({ pid: 4242, sleep_guard: "caffeinate", detached: true });
      expect(out).toMatchObject({ started: "new", pid: 4242 });
      expect(out.status).toContain("collect-status");
    });

    it("uses systemd-inhibit as the sleep guard on Linux", async () => {
      tools = ["systemd-inhibit"];
      const { cmd } = await detach();
      expect(cmd[0]).toBe("systemd-inhibit");
      expect(cmd).toContain(process.execPath);
    });

    it("starts all the same without a sleep guard", async () => {
      const { cmd, err } = await detach();
      expect(cmd[0]).toBe(process.execPath);
      expect(statusFile().sleep_guard).toBeNull();
      expect(err).toContain("No sleep guard");
    });

    it("passes the saved flags on when it resumes", async () => {
      await interrupted();
      const { cmd, out } = await detach();
      expect(out.started).toBe("resume");
      expect(valueOf(cmd, "--keyword")).toBe("React");
      expect(valueOf(cmd, "--since-days")).toBe("7");
    });

    it("really outlives its parent, in its own session, writing to the log", async () => {
      const log = join(data, "child.log");
      const pid = REAL_IO.spawnDetached([process.execPath, "-e", "console.log('up'); console.error('err')"], log);
      expect(pid).toBeGreaterThan(0);
      await vi.waitFor(() => expect(readFileSync(log, "utf8")).toBe("up\nerr\n"), 5000);
    });
  });

  describe("notifies", () => {
    it("once when a detached run ends", async () => {
      tools = ["osascript"];
      pages.set("React@0", cards(1, 2, 3));
      expect((await collect("--child")).code).toBe(0);
      expect(toolRuns).toHaveLength(1);
      expect(toolRuns[0]?.[0]).toBe("osascript");
      expect(toolRuns[0]?.at(-1)).toBe("LinkedIn: collected 3 vacancies");
    });

    it("with the reason when it stopped", async () => {
      tools = ["notify-send"];
      [offlineAfter, offlineCalls] = [0, 1000];
      expect((await collect("--child")).code).toBe(75);
      expect(toolRuns).toHaveLength(1);
      expect(toolRuns[0]?.[0]).toBe("notify-send");
      expect(toolRuns[0]?.at(-1)).toContain("no network");
    });

    it("nothing, without error, when there is no tool", async () => {
      expect((await collect("--child")).code).toBe(0);
      expect(toolRuns).toEqual([]);
    });

    it("nothing for a foreground run", async () => {
      tools = ["osascript"];
      expect((await collect()).code).toBe(0);
      expect(toolRuns).toEqual([]);
    });
  });
});
