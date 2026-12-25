import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NetworkError } from "../../job-triage/lib/http.mts";
import * as linkedin from "../../job-triage/sources/linkedin.mts";
import { capture, readJsonFile, tempDir } from "../../job-triage/tests/helpers.mts";
import { cluster, companies, main, matchKeepers, pipeline } from "../check.mts";
import { buildClusters, enrich, groupPairs, infoScore } from "../lib/clusters.mts";
import { io as pages } from "../lib/descriptions.mts";
import { acronym, clean, cleanKeepParens, companyAliases, companyKey, linkKey } from "../lib/keys.mts";
import {
  flattenCandidates, loadDescriptions, normaliseApplication, refuseTruncated, type Application, type Posting, type Vacancy,
} from "../lib/records.mts";
import {
  AGENCY, AUTO_MERGE, SUSPECT, compare, containment, overlaps, seniorityConflict, shingles, titleSimilarity,
} from "../lib/similarity.mts";

const TEXT = "we are building a scalable platform using python and typescript with strong ownership "
  + "across the whole stack and close collaboration with product teams every single week";
const OTHER = "an entirely different body of text about warehouse logistics and forklift "
  + "certification rules for the night shift crew in the northern depot";

const rec = (company: string, title: string, description = TEXT, extra: Posting = {}): Posting =>
  ({ company, title, description, ...extra });

const files = () => {
  const dir = tempDir();
  return {
    dir,
    path: (name: string) => join(dir, name),
    save(name: string, data: unknown): string {
      writeFileSync(join(dir, name), JSON.stringify(data));
      return join(dir, name);
    },
  };
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("the thresholds", () => {
  it("are the measured ones", () => {
    // These lines were measured on real batches (see the comments above them in
    // lib/similarity.mts and applications-check/SKILL.md). Changing one without
    // re-measuring risks merging two different jobs, so this test makes the change
    // deliberate: re-measure, then update both the constant and this test.
    expect([AUTO_MERGE, SUSPECT, AGENCY], "duplicate thresholds changed: re-measure first (CONTRIBUTING.md, Triage)")
      .toEqual([0.85, 0.5, 0.35]);
  });
});

describe("names", () => {
  it("ignores company suffix noise", () => {
    expect(companyKey("Acme Poland")).toBe(companyKey("Acme"));
    expect(companyKey("Acme Ltd")).toBe(companyKey("ACME"));
  });

  it("keeps different companies different", () => {
    expect(companyKey("Acme")).not.toBe(companyKey("Apex"));
  });

  it("strips title noise and parentheticals", () => {
    expect(clean("Senior Dev (React) - Remote")).toBe("senior dev");
  });

  it("knows a word's edge next to a Polish or Cyrillic letter", () => {
    expect(clean("Dev remoteą M / F")).toBe("dev remoteą");
    expect(companyKey("Żgroup Group")).toBe("żgroup");
  });

  it("keeps parentheticals in the strict form", () => {
    expect(cleanKeepParens("Senior Dev (React)")).toContain("(react)");
  });

  it("needs several words for an acronym", () => {
    expect(acronym("Acme Consulting Group")).toBe("acg");
    expect(acronym("Acme")).toBe("");
  });

  it("resolves an abbreviation to its full name", () => {
    expect(companyAliases(["ACG", "Acme Consulting Group"])).toEqual(new Map([["acg", "acme consulting"]]));
  });

  it("needs the full name in the same batch", () => {
    expect(companyAliases(["ACG"])).toEqual(new Map());
  });

  it("leaves an ambiguous acronym alone", () => {
    expect(companyAliases(["ACG", "Acme Consulting Group", "Apex Capital Group"])).toEqual(new Map());
  });
});

describe("seniority", () => {
  it("conflicts between junior and senior", () => {
    expect(seniorityConflict("Junior Developer", "Senior Developer")).toBe(true);
  });

  it("does not conflict when a title states nothing", () => {
    expect(seniorityConflict("Developer", "Senior Developer")).toBe(false);
  });

  it("takes mid and middle as one level", () => {
    expect(seniorityConflict("Mid Developer", "Middle Developer")).toBe(false);
  });
});

describe("similarity", () => {
  it("measures containment over the smaller set", () => {
    const longer = shingles(`${TEXT} plus an extra sentence that only the longer copy carries here`);
    expect(containment(shingles(TEXT), longer)).toBe(1);
  });

  it("is zero against nothing", () => {
    expect(containment(new Set(), shingles(TEXT))).toBe(0);
  });

  it("counts every pair of a batch the way one pair is counted", () => {
    const documents = [TEXT, OTHER, `${TEXT} ${OTHER}`, "", TEXT.slice(0, 80)].map(shingles);
    const found = new Map([...overlaps(documents)].map(([i, j, score]) => [`${i}-${j}`, score]));
    documents.forEach((a, i) => documents.slice(i + 1).forEach((b, at) => {
      expect(found.get(`${i}-${i + 1 + at}`) ?? 0).toBe(containment(a, b));
    }));
  });

  it("folds plurals in titles", () => {
    expect(titleSimilarity("Games Developer", "Game Developer")).toBe(1);
  });

  it("ignores scheme, www, query and trailing slash in a link", () => {
    expect(linkKey("HTTPS://www.Example.com/jobs/1/?utm=x#top")).toBe(linkKey("http://example.com/jobs/1"));
  });
});

describe("compare", () => {
  it("takes the same link as the same job", () => {
    const x = rec("Acme", "Dev", "alpha beta gamma", { link: "https://a.com/1?x=1" });
    const y = rec("Acme", "Dev", "completely different words here", { link: "https://a.com/1" });
    expect(compare(x, y).verdict).toBe("same");
  });

  it("merges identical descriptions", () => {
    expect(compare(rec("Acme", "Senior Dev"), rec("Acme Ltd", "Senior Developer"))).toEqual({ verdict: "same", score: 1 });
  });

  it("never compares different companies", () => {
    expect(compare(rec("Acme", "Dev"), rec("Apex", "Dev")).verdict).toBeNull();
  });

  it("does not merge across a seniority conflict", () => {
    expect(compare(rec("Acme", "Junior Dev"), rec("Acme", "Senior Dev")).verdict).toBeNull();
  });

  it("only suspects the same title with unrelated text", () => {
    expect(compare(rec("Acme", "Dev"), rec("Acme", "Dev", OTHER)).verdict).toBe("suspect");
  });

  it("matches an unreadable copy on the strict title", () => {
    const gone = { company: "Acme", title: "Senior Dev (React)", description: null };
    expect(compare(gone, rec("Acme", "Senior Dev (React)")).verdict).toBe("same");
  });

  it("only suspects an unreadable copy with different parentheses", () => {
    const gone = { company: "Acme", title: "Senior Dev (React Native)", description: null };
    expect(compare(gone, rec("Acme", "Senior Dev (Typescript)")).verdict).toBe("suspect");
  });
});

describe("infoScore", () => {
  it("rates a stated salary above a longer description", () => {
    const withSalary = rec("Acme", "Dev", "short text", { salary: { max: 9000 } });
    expect(infoScore(withSalary)).toBeGreaterThan(infoScore(rec("Acme", "Dev", "word ".repeat(600))));
  });

  it("rates an unreadable copy lowest", () => {
    expect(infoScore({ unreadable: "gone" })).toBeLessThan(infoScore(rec("Acme", "Dev")));
  });
});

describe("buildClusters", () => {
  it("merges the copies and keeps the rest apart", () => {
    const { clusters, suspects, agencies } = buildClusters([
      rec("Acme", "Senior Dev"),
      rec("Acme Ltd", "Senior Dev"),
      rec("Acme", "Junior Dev"),
      rec("Apex", "Senior Dev"),
    ]);
    expect(clusters).toEqual([[0, 1], [2], [3]]);
    expect(suspects).toEqual([]);
    const flagged = agencies.map(({ i, j }) => [i, j]);
    expect(flagged).toContainEqual([0, 3]);
    expect(flagged).not.toContainEqual([2, 3]);
  });

  it("clusters an abbreviation with its full name", () => {
    const { clusters, agencies } = buildClusters([rec("ACG", "Senior Dev"), rec("Acme Consulting Group", "Senior Dev")]);
    expect(clusters.map((c) => c.length)).toEqual([2]);
    expect(agencies).toEqual([]);
  });

  it("reports pairs that share a record as one group", () => {
    const pairs = [{ i: 0, j: 1, score: 0.6 }, { i: 4, j: 5, score: 0.5 }, { i: 2, j: 3, score: 0.7 }, { i: 1, j: 3, score: 0.8 }];
    expect(groupPairs(pairs)).toEqual([
      { members: [0, 1, 2, 3], scores: [0.6, 0.7, 0.8] },
      { members: [4, 5], scores: [0.5] },
    ]);
  });
});

describe("enrich", () => {
  it("fills blanks, pools tags and reports what the copies dispute", () => {
    const primary: Vacancy = { ref: "a:1", location: "Remote", keywords: ["TS"], salary: null };
    const other: Vacancy = { ref: "b:2", location: "Gdynia", keywords: ["TS", "Go"], salary: { min: 1, max: 2 } };
    expect(enrich(primary, [other]).borrowed).toEqual({ salary: "b:2", keywords: "b:2" });
    expect(primary).toMatchObject({
      salary: { min: 1, max: 2 },
      keywords: ["TS", "Go"],
      duplicates_disagree_on: { location: [{ value: "Remote", ref: "a:1" }, { value: "Gdynia", ref: "b:2" }] },
    });
  });
});

describe("cluster", () => {
  const item = (ref: string, company: string, title: string, description = TEXT) =>
    ({ ref, source: "onetap", company, title, link: null, description });

  it("collapses the copies and prints the summary beside the file", async () => {
    const f = files();
    const batch = f.save("batch.json", {
      items: [item("onetap:1", "Acme", "Dev"), item("onetap:2", "Acme Ltd", "Dev"), item("onetap:3", "Apex", "Dev"),
        item("onetap:4", "Acme", "Dev", OTHER)],
      note: "kept",
    });
    const { out, err } = await capture(() => cluster({ batch, out: f.path("out.json") }));
    const saved = readJsonFile(f.path("out.json"));
    expect(saved).toMatchObject({ note: "kept", to_judge: 3, collapsed: 1 });
    expect(saved.duplicates).toMatchObject([{ ref: "onetap:2", duplicate_of: "onetap:1" }]);
    expect(saved.items[0].also_seen_as).toEqual([{ ref: "onetap:2", source: "onetap", link: null, board: null, title: "Dev" }]);
    expect(saved.suspected_duplicates).toMatchObject([{ refs: ["onetap:1", "onetap:4"], containment: [0, 0] }]);
    expect(saved.same_job_different_company[0].question).toContain("one role (100% of the shorter");
    expect(readFileSync(f.path("out.json"), "utf8")).toContain('"containment": 1.0');
    expect(Object.keys(JSON.parse(out))).toEqual(
      ["to_judge", "collapsed", "clusters", "suspected_duplicates", "same_job_different_company"]);
    expect(err).toContain("4 records -> 3 to judge, 1 collapsed, 1 suspected and 2 cross-company group(s)");
  });
});

describe("queries", () => {
  const run = async (verdicts: object[], items: object[]) => {
    const f = files();
    const { out } = await capture(() =>
      main(["queries", "--verdicts", f.save("v.json", verdicts), "--batch", f.save("b.json", { items })]));
    return JSON.parse(out);
  };

  it("asks once per company, by its shortest spelling, and skips the rejected", async () => {
    const got = await run(
      ["1", "2", "3"].map((id) => ({ ref: `onetap:${id}`, verdict: id === "3" ? "NOT_INTERESTED" : "SAVED" })),
      [{ ref: "onetap:1", company: "Acme Ltd" }, { ref: "onetap:2", company: "Acme" }, { ref: "onetap:3", company: "Apex" }],
    );
    expect(got).toMatchObject({ keepers: 2, calls: 1, queries: [{ query: "Acme", for: ["onetap:1", "onetap:2"] }] });
    expect(got.how).toContain("run `check.mts match --candidates <that file>`");
  });

  it("falls back to the long words of the title without a company", async () => {
    const got = await run([{ ref: "linkedin:1", verdict: "UNDECIDED", title: "Lead Platform Data Engineer" }], []);
    expect(got.queries).toEqual([{ query: "platform engineer", for: ["linkedin:1"] }]);
  });

  it("takes either a verdicts file or a queue", async () => {
    expect((await capture(() => main(["queries"]))).code).toBe(2);
    expect((await capture(() => main(["queries", "--verdicts", "a", "--queue", "b"]))).code).toBe(2);
  });
});

describe("match", () => {
  const tracked = (over: Partial<Application> = {}, vacancy: object = {}): Application => ({
    id: "app1", status: "SAVED", vacancyId: "old", updatedAt: "2026-11-01T00:00:00.000Z",
    vacancy: { id: "old", companyName: "Acme", title: "Software Developer", link: "https://onetap.work/job/x-old/", ...vacancy },
    ...over,
  });
  type Setup = {
    duplicates?: object[]; applications?: Application[]; descriptions?: object | null; batch?: object; events?: unknown;
  };

  const run = async (verdict: object, setup: Setup = {}) => {
    const { duplicates = [], applications = [tracked()], descriptions = { old: "" }, batch = {}, events } = setup;
    const f = files();
    const result = await capture(() => matchKeepers({
      verdicts: f.save("verdicts.json", [verdict]),
      batch: f.save("batch.json", {
        items: [{
          ref: "onetap:new", company: "Acme", title: "Software Developer", link: "https://onetap.work/job/x-new/",
          description: TEXT,
        }],
        duplicates,
        ...batch,
      }),
      candidates: f.save("cands.json", { Acme: { total: applications.length, applications } }),
      descriptions: descriptions && f.save("desc.json", descriptions),
      events: events === undefined ? null : f.save("events.json", events),
      cache: null, workers: 6, no_fetch: true, out: f.path("out.json"),
    }));
    const written = result.code === 0 ? readJsonFile(f.path("out.json")) as Record<string, unknown>[] : [];
    return { ...result, report: result.code === 0 ? JSON.parse(result.out) : null, written, first: written[0] };
  };

  it("turns an open question about a tracked job into a duplicate", async () => {
    const { first } = await run({ ref: "onetap:new", verdict: "UNDECIDED", question: "Python next to TS - take it?" });
    expect(first).toMatchObject({ verdict: "NOT_INTERESTED", was: "UNDECIDED" });
    expect(first?.reason).toContain("Python next to TS");
  });

  it("writes the copy of an undecided that became a duplicate", async () => {
    const { first, written } = await run({ ref: "onetap:new", verdict: "UNDECIDED", question: "Q?" },
      { duplicates: [{ ref: "onetap:copy", duplicate_of: "onetap:new" }] });
    expect(first?.verdict).toBe("NOT_INTERESTED");
    expect(written.find((v) => v.ref === "onetap:copy")).toMatchObject({ verdict: "NOT_INTERESTED", duplicate_of: "onetap:new" });
  });

  it("leaves the copy of a still undecided unwritten", async () => {
    const { written } = await run({ ref: "onetap:new", verdict: "UNDECIDED", question: "Q?" },
      { duplicates: [{ ref: "onetap:copy", duplicate_of: "onetap:new" }], applications: [] });
    expect(written.map((v) => v.ref)).not.toContain("onetap:copy");
  });

  it("still flips a keeper", async () => {
    const { first } = await run({ ref: "onetap:new", verdict: "SAVED", reason: "Fits." });
    expect(first).toMatchObject({ verdict: "NOT_INTERESTED", was: "SAVED", duplicate: true });
  });

  it("asks when the title matches and the descriptions disagree", async () => {
    const { first, report, err } = await run({ ref: "onetap:new", verdict: "SAVED" }, { descriptions: { old: OTHER } });
    expect(first).toMatchObject({ verdict: "UNDECIDED", was: "SAVED", possible_duplicate: true });
    expect(first?.question).toContain("(title similarity 1.00, description containment 0.00)");
    expect(report).toMatchObject({ duplicates_found: 0, possible_duplicates: 1, still_keepers: 0 });
    expect(err).toContain("  onetap:new  Acme / Software Developer\n");
  });

  it("matches on the link and on the LinkedIn id before anything else", async () => {
    const byLink = await run({ ref: "onetap:new", verdict: "SAVED" },
      { applications: [tracked({}, { companyName: "Apex", link: "http://onetap.work/job/x-new" })] });
    expect(byLink.report.hits[0].matched_by).toBe("link");
    const byId = await run({ ref: "linkedin:123456789", verdict: "SAVED", company: "Acme" },
      { applications: [tracked({ notes: "LinkedIn 123456789" }, { companyName: "Apex" })] });
    expect(byId.report.hits[0].matched_by).toBe("linkedin job id");
  });

  describe("an archived record", () => {
    const EXPIRED = "2026-11-01: expired (expiresAt 2026-10-30) - not applied.";
    const archived = (notes: string | null = EXPIRED, vacancy: object = {}) => tracked({ status: "ARCHIVED", notes }, vacancy);
    const KEEPER = { ref: "onetap:new", verdict: "SAVED", reason: "Fits." };
    const moved = (fromStatus: string | null, toStatus: string) => ({ events: [{ applicationId: "app1", fromStatus, toStatus }] });

    it("becomes a question when the job is open again", async () => {
      const { first, report } = await run(KEEPER, { applications: [archived()], descriptions: { old: TEXT } });
      expect(first).toMatchObject({ verdict: "UNDECIDED", was: "SAVED" });
      for (const part of ["do you want it now?", "Acme / Software Developer", "[ARCHIVED]", EXPIRED]) expect(first?.question).toContain(part);
      expect(report).toMatchObject({ duplicates_found: 0, possible_duplicates: 1 });
    });

    it("becomes a question on the same link too", async () => {
      const { first } = await run(KEEPER, { applications: [archived(null, { link: "https://onetap.work/job/x-new/" })] });
      expect(first?.verdict).toBe("UNDECIDED");
    });

    it("does not hide another record of the job that was applied to", async () => {
      const applied = { ...tracked({ id: "app2", status: "APPLIED", vacancyId: "sent" }, { id: "sent" }) };
      const { first } = await run(KEEPER, { applications: [archived(), applied], descriptions: { old: TEXT, sent: TEXT } });
      expect(first).toMatchObject({ verdict: "NOT_INTERESTED", duplicate: true });
      expect(first?.reason).toContain("as APPLIED");
    });

    it("still flips when it was archived for its gateway", async () => {
      const { first } = await run(KEEPER, { applications: [archived("gateway: jobleads.com, skipped by policy (paid)")] });
      expect(first?.verdict).toBe("NOT_INTERESTED");
    });

    it("is named before weaker lookalikes and after a question already open, whatever their length", async () => {
      const other = tracked({ id: "app2", vacancyId: "other" }, { id: "other", title: "Software Developer II", link: "l".repeat(900) });
      const long = { ref: "onetap:new", verdict: "UNDECIDED", question: "Q".repeat(980) };
      const { first } = await run(long, { applications: [other, archived()], descriptions: { old: TEXT, other: "" } });
      expect(first?.question).toContain(EXPIRED);
      expect(String(first?.question).length).toBeLessThanOrEqual(1000);
    });

    it("stays a question when a dismissal was taken back before it was archived", async () => {
      const events = [
        { applicationId: "app1", fromStatus: "SAVED", toStatus: "ARCHIVED", createdAt: "2026-11-03" },
        { applicationId: "app1", fromStatus: null, toStatus: "NOT_INTERESTED", createdAt: "2026-11-01" },
        { applicationId: "app1", fromStatus: "NOT_INTERESTED", toStatus: "SAVED", createdAt: "2026-11-02" },
      ];
      expect((await run(KEEPER, { applications: [archived()], events: [{ events }] })).first?.verdict).toBe("UNDECIDED");
    });

    it.each([
      [{ total: 120, ...moved("SAVED", "ARCHIVED") }, "1 of 120 events"], [null, "as they came"], [{ content: [] }, "as they came"],
    ])("refuses a history file that is partial or something else: %j", async (events, message) => {
      expect((await run(KEEPER, { applications: [archived()], events })).code).toContain(message);
    });

    it.each(["APPLIED", "REJECTED", "NOT_INTERESTED", "INTERVIEW"])("still flips when it was once %s", async (status) => {
      const { first } = await run(KEEPER, { applications: [archived()], events: moved(status, "ARCHIVED") });
      expect(first?.verdict).toBe("NOT_INTERESTED");
    });

    // The envelope and fields as get_application_events really answers them.
    it.each([
      ["was already archived when history began", [[null, "ARCHIVED", "BACKFILL"]], "UNDECIDED"],
      ["was declined before history began and archived later",
        [[null, "NOT_INTERESTED", "BACKFILL"], ["NOT_INTERESTED", "ARCHIVED", "WEB"]], "NOT_INTERESTED"],
    ])("reads a real answer for a record that %s", async (_, moves, verdict) => {
      const events = moves.map(([fromStatus, toStatus, source], i) => ({
        id: `e${i}`, applicationId: "app1", vacancyId: "old", fromStatus, toStatus, source, createdAt: `2026-11-0${i + 1}T10:00:00.000Z`,
      }));
      const { first } = await run(KEEPER, { applications: [archived()], events: [{ total: events.length, events }] });
      expect(first?.verdict).toBe(verdict);
    });

    it("says which history to read before asking, only while it is unread", async () => {
      const unread = await run(KEEPER, { applications: [archived()] });
      expect(unread.first?.question).toContain("(application history not checked)");
      expect(unread.err).toContain('get_application_events with applicationIds ["app1"]');
      const read = await run(KEEPER, { applications: [archived()], events: { total: 0, events: [] } });
      expect(read.first?.question).toContain("with no known application");
      expect(read.err).not.toContain("get_application_events");
    });

    it("stays a question when its history holds only the save", async () => {
      const { first } = await run(KEEPER, { applications: [archived()], events: moved("SAVED", "ARCHIVED") });
      expect(first?.verdict).toBe("UNDECIDED");
    });
  });

  it("refuses to go on while a tracked record has no description", async () => {
    const { code } = await run({ ref: "onetap:new", verdict: "SAVED" }, { descriptions: null });
    expect(code).toContain("1 tracked record(s) share a company with a keeper");
    expect(code).toContain("  old  Acme / Software Developer  (not fetched)");
  });

  it("reports only the groups that still have a surviving verdict", async () => {
    const { report, out } = await run({ ref: "onetap:new", verdict: "SAVED" }, {
      applications: [],
      batch: {
        suspected_duplicates: [{ refs: ["onetap:new", "onetap:x"], containment: [1, 1] }],
        same_job_different_company: [{ pair: ["onetap:new", "onetap:y"], containment: 1 }],
      },
    });
    expect(report).toMatchObject({ suspected_duplicates_total: 1, same_job_different_company_total: 1 });
    expect(report.suspected_duplicates_live).toHaveLength(1);
    expect(out).toContain('"containment": 1.0');
    const rejected = await run({ ref: "onetap:new", verdict: "NOT_INTERESTED" },
      { applications: [], batch: { suspected_duplicates: [{ refs: ["onetap:new"], containment: [0.5, 0.6] }] } });
    expect(rejected.report).toMatchObject({ suspected_duplicates_total: 1, suspected_duplicates_live: [] });
  });
});

describe("a truncated answer", () => {
  it("is refused when it holds one page of more", async () => {
    const { truncated } = flattenCandidates({ Żółw: { total: 150, applications: [] } });
    const { code } = await capture(() => refuseTruncated(truncated));
    expect(code).toContain('[{"query": "\\u017b\\u00f3\\u0142w", "returned": 0, "total": 150}]');
  });

  it("passes when it is complete", () => {
    const { truncated } = flattenCandidates({ Acme: { total: 0, applications: [] } });
    expect(() => refuseTruncated(truncated)).not.toThrow();
  });
});

describe("loadDescriptions", () => {
  it("reads inline JSON as it is", () => {
    expect(loadDescriptions(' {"v1": ""}')).toEqual(new Map([["v1", ""]]));
  });

  it("unwraps raw get_vacancy responses", () => {
    const got = loadDescriptions('{"v1": {"id": "v1", "descriptionText": "text"}, "v2": {"id": "v2", "title": "T"}, '
      + '"v3": {"vacancy": {"descriptionText": "nested"}}}');
    expect(Object.fromEntries(got)).toEqual({ v1: "text", v2: "", v3: "nested" });
  });

  it("reads a path from the file", () => {
    expect(loadDescriptions(files().save("d.json", { v1: "text" }))).toEqual(new Map([["v1", "text"]]));
  });
});

type App = Application & { vacancyId: string; _description: string };
type AppFields = { description?: string; link?: string; notes?: string };

const app = (id: string, company: string, title: string, status: string, fields: AppFields = {}): App => ({
  id: `app-${id}`, status, vacancyId: id, notes: fields.notes ?? null, updatedAt: "2026-11-01T00:00:00.000Z",
  vacancy: { id, companyName: company, title, link: fields.link ?? `https://onetap.work/job/${id}/` },
  _description: fields.description ?? TEXT,
});

describe("before applying", () => {
  const clustered = async (f: ReturnType<typeof files>, apps: App[]) => {
    const built = f.path("pipeline.json");
    const out = f.path("pipeline.clustered.json");
    await capture(() => pipeline({
      applications: [f.save("live.json", { total: apps.length, applications: apps })],
      descriptions: f.save("desc.json", Object.fromEntries(apps.map((a) => [a.vacancyId, a._description]))),
      cache: null, no_fetch: true, workers: 1, out: built,
    }));
    await capture(() => cluster({ batch: built, out }));
    return out;
  };

  type Setup = { config?: object; targets?: object; candidates?: object };
  const decide = async (apps: App[], queued: string[], { config, targets, candidates }: Setup = {}) => {
    const f = files();
    const queue = apps.filter((a) => queued.includes(a.vacancyId));
    const out = f.path("decisions.json");
    const args = {
      queue: f.save("queue.json", { total: queue.length, applications: queue }),
      pipeline: await clustered(f, apps),
      candidates: candidates ? f.save("cands.json", candidates) : null,
      apply_targets: targets ? JSON.stringify(targets) : null,
      config: config ? f.save("config.json", config) : null,
      out,
    };
    await capture(() => companies(args));
    const { decisions } = readJsonFile(out) as { decisions: Record<string, any>[] };
    return Object.fromEntries(decisions.map((d) => [d.vacancyId as string, d]));
  };

  it("keeps the most advanced status as the primary", async () => {
    const batch = readJsonFile(await clustered(files(), [
      app("saved", "Acme", "Software Developer", "SAVED", { description: `${TEXT} ${"word ".repeat(400)}` }),
      app("talks", "Acme", "Developer", "INTERVIEW"),
    ]));
    expect(batch.items.map((i: Vacancy) => i.ref)).toEqual(["onetap:talks"]);
    expect(batch.duplicates[0].duplicate_of).toBe("onetap:talks");
  });

  it("takes the vacancy id from the application when the vacancy has none", () => {
    const a = app("v1", "Acme", "Dev", "SAVED");
    delete a.vacancy?.id;
    expect(normaliseApplication(a).ref).toBe("onetap:v1");
  });

  it("skips a job already applied to and offers it as a duplicate", async () => {
    const { q } = await decide(
      [app("q", "Acme", "Developer", "SAVED"), app("old", "Acme Ltd", "Software Developer", "APPLIED")], ["q"]);
    expect(q?.action).toBe("skip");
    expect(q?.offer[0].status).toBe("NOT_INTERESTED");
    expect(q?.offer[0].notes).toMatch(/^Duplicate - already in the pipeline as APPLIED since 2026-11-01: Acme Ltd \//);
    expect(q?.offer[0].notes).toContain("Matched on the description");
  });

  it("skips a rejected job too", async () => {
    const { q } = await decide([app("q", "Acme", "Developer", "SAVED"), app("old", "Acme", "Developer", "REJECTED")], ["q"]);
    expect(q?.action).toBe("skip");
  });

  it("applies to one of two saved copies", async () => {
    const got = await decide([
      app("a", "Acme", "Developer", "SAVED", { description: `${TEXT} salary detail here` }),
      app("b", "Acme", "Developer", "SAVED"),
    ], ["a", "b"]);
    expect(Object.values(got).map((d) => d.action).sort()).toEqual(["apply", "skip"]);
  });

  it("offers to drop the saved copy that is not queued", async () => {
    const { a } = await decide([app("a", "Acme", "Developer", "SAVED"), app("b", "Acme", "Developer", "SAVED")], ["a"]);
    expect(a).toMatchObject({ action: "apply", offer: [{ vacancyId: "b", status: "NOT_INTERESTED" }] });
    expect(a?.notes).toEqual(["the same job is saved more than once; this is the copy applied to"]);
  });

  it("asks about one role from two agencies", async () => {
    const { a } = await decide(
      [app("a", "Agency One", "Developer", "SAVED"), app("b", "Agency Two", "Developer", "SAVED")], ["a"]);
    expect(a?.action).toBe("ask");
    expect(a?.because[0]).toContain("two agencies");
  });

  it("asks about another role during a process by default", async () => {
    const { q } = await decide([app("q", "Acme", "Developer", "SAVED"),
      app("o", "Acme", "Data Engineer", "INTERVIEW", { description: OTHER })], ["q"]);
    expect(q?.action).toBe("ask");
    expect(q?.records[0].relation).toBe("other_role");
  });

  it("applies to another role after a rejection by default", async () => {
    const { q } = await decide([app("q", "Acme", "Developer", "SAVED"),
      app("o", "Acme", "Data Engineer", "REJECTED", { description: OTHER })], ["q"]);
    expect(q?.action).toBe("apply");
    expect(q?.notes).not.toEqual([]);
  });

  it("takes the policy from the config", async () => {
    const { q } = await decide([app("q", "Acme", "Developer", "SAVED"),
      app("o", "Acme", "Data Engineer", "REJECTED", { description: OTHER })], ["q"],
    { config: { duplicateCheck: { otherRoleAfterRejection: "skip", otherRoleAfterApplied: "maybe" } } });
    expect(q?.action).toBe("skip");
  });

  it("takes an Apply link that leads to an applied posting as the same job", async () => {
    const { q } = await decide([
      app("q", "Board Copy", "Developer", "SAVED", { description: OTHER }),
      app("old", "Acme", "Engineer", "APPLIED", { notes: "Applied 2026-10-01 via Lever (https://jobs.lever.co/acme/1)." }),
    ], ["q"], { targets: { q: "https://jobs.lever.co/acme/1?utm=x" } });
    expect(q?.action).toBe("skip");
  });

  it("applies when nothing is known", async () => {
    const { q } = await decide([app("q", "Acme", "Developer", "SAVED")], ["q"]);
    expect(q).toMatchObject({ action: "apply", records: [] });
  });

  it("refuses a queued vacancy the pipeline lacks, and a batch that is not a clustered pipeline", async () => {
    const f = files();
    const queue = f.save("queue.json", { total: 1, applications: [app("q", "Acme", "Developer", "SAVED")] });
    const rest = { queue, candidates: null, apply_targets: null, config: null, out: null };
    const lacking = await clustered(f, [app("x", "Acme", "Developer", "SAVED")]);
    expect((await capture(() => companies({ ...rest, pipeline: lacking }))).code).toContain("not in the pipeline batch");
    const raw = await capture(() => companies({ ...rest, pipeline: f.path("pipeline.json") }));
    expect(raw.code).toContain("expected the live pipeline after `check.mts pipeline` and `check.mts cluster`.");
  });

  it("adds the candidates the pipeline lacks", async () => {
    const { q } = await decide([app("q", "Acme", "Developer", "SAVED")], ["q"], {
      candidates: { Acme: { total: 1, applications: [app("o", "Acme Group", "Data Engineer", "TEST_TASK", { description: OTHER })] } },
    });
    expect(q?.action).toBe("ask");
  });
});

describe("pipeline", () => {
  const run = (f: ReturnType<typeof files>, applications: object[], over: object = {}) => capture(() => pipeline({
    applications: [f.save("live.json", applications)], descriptions: null, cache: f.path("cache"), no_fetch: false,
    workers: 2, out: f.path("out.json"), ...over,
  }));
  const page = (posting: object) => Buffer.from(
    `<script type="application/ld+json">{broken</script><script type="application/ld+json">${JSON.stringify(posting)}</script>`
    + " ".repeat(2000));

  it("refuses a file that holds one page of more", async () => {
    const f = files();
    const path = f.save("saved.json", { total: 148, applications: [] });
    const { code } = await capture(() => main(["pipeline", "--applications", path]));
    expect(code).toContain("reported total=148 but this file only holds 0 records");
  });

  it("reads a posting off its public page once and keeps the page", async () => {
    const f = files();
    const fetchPage = vi.spyOn(pages, "fetchPage").mockResolvedValue(page({
      "@type": "JobPosting", description: "<p>Hello &amp; welcome</p><ul><li>One</li></ul>", datePosted: "2026-10-01",
      employmentType: "FULL_TIME", jobLocation: [{ address: { addressLocality: "Gdynia" } }],
    }));
    for (let i = 0; i < 2; i++) expect((await run(f, [app("v1", "Acme", "Dev", "SAVED")])).err).toContain("1 with a description");
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(readJsonFile(f.path("out.json")).items[0]).toMatchObject({
      description: "Hello & welcome\n One", published_at: "2026-10-01", employment: ["FULL_TIME"], location: "Gdynia",
    });
  });

  it("reads a custom vacancy back from LinkedIn and names what is still blank", async () => {
    const f = files();
    mkdirSync(f.path("data"));
    vi.stubEnv("JOB_TRIAGE_DATA_DIR", f.path("data"));
    vi.spyOn(pages, "fetchPage").mockRejectedValue(new NetworkError("no route"));
    const request = vi.spyOn(linkedin.io, "request")
      .mockResolvedValue('<div class="show-more-less-html__markup">From LinkedIn</div>');
    vi.spyOn(linkedin.io, "polite").mockResolvedValue();
    const { err } = await run(f, [
      app("v1", "Acme", "Dev", "SAVED", { notes: "LinkedIn job 123456789" }), app("v2", "Apex", "Ops", "SAVED"),
    ]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(readFileSync(f.path("cache/linkedin-123456789.txt"), "utf8")).toBe("From LinkedIn");
    expect(readJsonFile(f.path("out.json"))).toMatchObject({
      count: 2,
      without_description: [{ id: "v2", company: "Apex", title: "Ops", why: "fetch failed: no route" }],
      items: [{ description: "From LinkedIn" }, { description: null }],
    });
    expect(err).toContain("  v2  Apex / Ops  (fetch failed: no route)\n");
  });
});
