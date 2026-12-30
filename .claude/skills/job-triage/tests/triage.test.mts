import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as dataDir from "../../../../lib/data-dir.mts";
import * as triage from "../triage.mts";
import { capture, readJsonFile, tempDir, writeJsonFile } from "../../../../lib/tests/helpers.mts";

let tmp: string;
const REAL_IO = { ...triage.io };

beforeEach(() => {
  tmp = tempDir();
  vi.stubEnv(dataDir.ENV_VAR, tmp);
});
afterEach(() => {
  Object.assign(triage.io, REAL_IO);
  vi.unstubAllEnvs();
});

const cli = (...argv: string[]) => capture(() => triage.main(argv));

/** Runs a command that has to be refused, and hands back the reason. */
async function refusal(...argv: string[]): Promise<string> {
  const { code } = await cli(...argv);
  expect(code).toEqual(expect.any(String));
  return String(code);
}

const file = (name: string, content: unknown): string => {
  const path = join(tmp, name);
  if (typeof content === "string") writeFileSync(path, content);
  else writeJsonFile(path, content);
  return path;
};

describe("a onetap response", () => {
  it("is mapped to the fields a judge reads", () => {
    const [record] = triage.normaliseOnetap({ vacancies: [{
      id: "abc",
      title: "Backend Engineer",
      companyName: "Acme",
      cities: [{ name: "Berlin" }, { name: "Munich" }],
      workplaceType: ["REMOTE"],
      salary: { min: 5000, max: 7000, currency: "eur", period: "MONTH", id: "x" } as object,
      descriptionText: "Build services.",
      link: "https://onetap.work/job/abc/",
      source: { sitemapJobPostingIndexingSourceData: { name: "Indeed" } },
    }] });
    expect(record).toMatchObject({
      ref: "onetap:abc", source: "onetap", company: "Acme", location: "Berlin, Munich", board: "Indeed",
    });
    expect(record?.salary).toEqual({ min: 5000, max: 7000, currency: "eur", period: "MONTH" });
  });

  it("may be a bare list, with every optional field missing", () => {
    expect(triage.normaliseOnetap([{ id: "z" }])).toMatchObject([
      { ref: "onetap:z", location: null, salary: null, keywords: [] },
    ]);
  });
});

describe("a LinkedIn posting", () => {
  it("carries hints, not tags as facts", () => {
    const [record] = triage.normaliseLinkedin({ jobs: [{
      ok: true, job_id: "111", title: "Dev", company: "Acme", location: "Berlin", description: "text",
      link: "https://www.linkedin.com/jobs/view/111", salary_hints: ["EUR 5000 - 6000 per month"], seniority: "Associate",
    }] });
    expect(record).toMatchObject({
      ref: "linkedin:111", workplace: null, salary: null, salary_hints: ["EUR 5000 - 6000 per month"],
      seniority_tag: "Associate",
    });
    expect(record).not.toHaveProperty("unreadable");
  });

  it("stays visible when it is unreadable", () => {
    const [record] = triage.normaliseLinkedin([{ ok: false, job_id: "222", link: "l", error: "gone" }]);
    expect(record).toMatchObject({ ref: "linkedin:222", unreadable: "gone", description: null });
  });
});

describe("fold", () => {
  it("drops case, diacritics and the Polish l", () => {
    expect(triage.fold("  Źdźbło  Zażółć\n GĘŚLĄ ")).toBe("zdzblo zazolc gesla");
  });

  it("unifies curly quotes", () => {
    expect(triage.fold("“x” ‘y’ ’z")).toBe("\"x\" 'y' 'z");
  });
});

describe("quotesIn", () => {
  it("finds quoted fragments", () => {
    expect(triage.quotesIn("Gate 1 - Framework X is the frontend: 'Framework X is the frontend'."))
      .toEqual(["framework x is the frontend"]);
  });

  it("splits on an ellipsis and drops short fragments", () => {
    expect(triage.quotesIn('Gate 3 - "must work on site ... five days a week" and "ok"'))
      .toEqual(["must work on site", "five days a week"]);
  });

  it("ignores apostrophes inside words", () => {
    expect(triage.quotesIn("The company's stack isn't a fit")).toEqual([]);
  });

  it("takes a Polish letter for a letter next to a quote", () => {
    expect(triage.quotesIn("wymóg: 'praca z biura w Łodzi'ą")).toEqual([]);
  });
});

describe("onetap pages", () => {
  // Padded like real cursors: the `=` must not be read as the separator.
  const C1 = "Y3Vyc29yLTE=";
  const C2 = "Y3Vyc29yLTAy==";
  const page = (name: string, ids: string[], cursor: string | null) =>
    file(name, { vacancies: ids.map((id) => ({ id })), nextCursor: cursor });
  const chain = (): [string, string, string] => [
    page("p1.json", ["a", "b"], C1),
    `${C1}=${page("p2.json", ["b", "c"], C2)}`,
    `${C2}=${page("p3.json", ["d"], null)}`,
  ];
  const refs = (...args: string[]) => triage.onetapPages(args).map((r) => r.ref).sort();
  const refuse = (...args: string[]) => refusal("batch", "--onetap", ...args);

  it("in any order become one list, a repeat kept once", () => {
    const [first, second, third] = chain();
    expect(refs(third, first, second, second)).toEqual(["onetap:a", "onetap:b", "onetap:c", "onetap:d"]);
  });

  it("are refused when a middle page is missing, and the gap is named", async () => {
    const [first, , third] = chain();
    const message = await refuse(first, third);
    expect(message).toContain(`p1.json has no page: fetch it with cursor ${C1} `);
    expect(message).toContain("the page before ");
    expect(message).toContain("p3.json is missing");
  });

  it("are refused when the first page is missing", async () => {
    const [, second, third] = chain();
    const message = await refuse(second, third);
    expect(message).toContain("the first page is missing");
    expect(message).toContain("p2.json is missing");
  });

  it("are refused when the last page is missing", async () => {
    const [first, second] = chain();
    expect(await refuse(first, second)).toContain(`p2.json has no page: fetch it with cursor ${C2} `);
  });

  it("are refused when several are bare, and the form is shown", async () => {
    const message = await refuse(page("p1.json", ["a"], C1), page("p2.json", ["b"], null));
    expect(message).toContain("'<cursor>=page2.txt'");
  });

  it("are refused when one cursor has two responses", async () => {
    const [first, second, third] = chain();
    expect(await refuse(first, second, `${C1}=${page("again.json", ["e"], C2)}`, third)).toContain("same cursor");
  });

  it("are refused when they loop", async () => {
    expect(await refuse(page("p1.json", ["a"], C1), `${C1}=${page("p2.json", ["b"], C1)}`)).toContain("loop");
  });

  it("are refused with a detached loop", async () => {
    const message = await refuse(page("p1.json", ["a"], null), `${C1}=${page("p2.json", ["b"], C1)}`);
    expect(message).toContain("not part of the chain");
  });

  it("keep the padding of a cursor out of the separator", () => {
    for (const cursor of ["abc", "abc=", "abc=="]) {
      expect(triage.onetapPageArg(`${cursor}=a=b.json`)).toEqual({ cursor, path: "a=b.json" });
    }
  });

  it("may be an existing file with = in its name", () => {
    expect(refs(page("run=1.json", ["a"], null))).toEqual(["onetap:a"]);
  });

  it("name a path that does not exist", async () => {
    expect(await refuse(`${C1}=nope.json`)).toContain("nope.json");
  });

  it("may be one complete page or a bare list", () => {
    expect(refs(page("p1.json", ["a"], null))).toEqual(["onetap:a"]);
    expect(refs(file("list.json", [{ id: "z" }]))).toEqual(["onetap:z"]);
  });
});

describe("merge", () => {
  const FITS = { verdict: "SAVED", reason: "Fits." };
  const run = (...flags: string[]) =>
    cli("merge", "--batch", join(tmp, "batch.json"), "--dir", tmp, "-o", join(tmp, "verdicts.json"), ...flags);
  const merged = async (...flags: string[]) => {
    const { out, code } = await run(...flags);
    expect(code).toBe(0);
    return JSON.parse(out);
  };
  const isWritten = () => existsSync(join(tmp, "verdicts.json"));

  beforeEach(() => void file("batch.json", { items: [
    { ref: "onetap:1", title: "Dev", location: "Berlin", description: "The team works in Framework X for the whole frontend." },
    { ref: "onetap:2", title: "Dev", location: "Berlin", description: "Plain text." },
  ] }));

  it("writes the verdicts of a clean run", async () => {
    file("v_000.json", [
      { ref: "onetap:1", verdict: "NOT_INTERESTED", reason: "Gate 1 - Framework X: 'works in Framework X for the whole frontend'." },
      { ref: "onetap:2", ...FITS },
    ]);
    expect(await merged()).toMatchObject({ problems: [], recheck: [], counts: { SAVED: 1 } });
    expect(readJsonFile(join(tmp, "verdicts.json"))).toHaveLength(2);
  });

  it("stops at a posting without a verdict", async () => {
    file("v_000.json", [{ ref: "onetap:2", ...FITS }]);
    const { out, code } = await run();
    expect(code).toBe("1 structural problem(s) - nothing written");
    expect(JSON.parse(out).problems).toEqual(["onetap:1: no verdict"]);
    expect(isWritten()).toBe(false);
  });

  it("with --partial lists the unjudged and still checks the quotes", async () => {
    file("v_000.json", [{ ref: "onetap:2", verdict: "NOT_INTERESTED", reason: "Gate 2 - 'invented line'." }]);
    const report = await merged("--partial");
    expect(report).toMatchObject({ unjudged: ["onetap:1"], problems: [], recheck: [{ ref: "onetap:2" }] });
    expect(readJsonFile(join(tmp, "verdicts.json"))).toMatchObject([{ ref: "onetap:2" }]);
  });

  it("with --partial refuses a folder without verdict files", async () => {
    expect((await run("--partial")).code).toContain("--dir");
    expect(isWritten()).toBe(false);
  });

  it("with --partial still refuses a posting judged twice", async () => {
    file("v_000.json", [{ ref: "onetap:1", ...FITS }]);
    file("v_001.json", [{ ref: "onetap:1", ...FITS }]);
    expect((await run("--partial")).out).toContain("judged twice (v_000.json and v_001.json)");
    expect(isWritten()).toBe(false);
  });

  it("stops at a posting judged twice", async () => {
    file("v_000.json", [{ ref: "onetap:1", ...FITS }, { ref: "onetap:2", ...FITS }]);
    file("v_001.json", [{ ref: "onetap:1", ...FITS }]);
    expect((await run()).code).toBe("1 structural problem(s) - nothing written");
  });

  it("wants a question for UNDECIDED and a reason for a rejection", async () => {
    file("v_000.json", [{ ref: "onetap:1", verdict: "UNDECIDED" }, { ref: "onetap:2", verdict: "NOT_INTERESTED" }]);
    expect(JSON.parse((await run()).out).problems).toEqual([
      "onetap:1: UNDECIDED without a question", "onetap:2: NOT_INTERESTED without a reason",
    ]);
  });

  it("sends a quote missing from the posting to recheck", async () => {
    file("v_000.json", [
      { ref: "onetap:1", verdict: "NOT_INTERESTED", reason: "Gate 1 - 'requires ten years of Cobol experience'." },
      { ref: "onetap:2", verdict: "NOT_INTERESTED", reason: "Gate 2 - not a fit" },
    ]);
    expect((await merged()).recheck).toEqual([
      { ref: "onetap:1", why: "quote not in the posting", missing: ["requires ten years of cobol experience"] },
      { ref: "onetap:2", why: "no quote" },
    ]);
  });

  it("matches a quote whatever its case and diacritics", async () => {
    file("v_000.json", [
      { ref: "onetap:1", verdict: "NOT_INTERESTED", reason: "Gate 1 - 'WORKS IN FRAMEWORK X FOR THE WHOLE FRONTEND'." },
      { ref: "onetap:2", ...FITS },
    ]);
    expect((await merged()).recheck).toEqual([]);
  });
});

describe("chunk", () => {
  it("splits a batch into files and balances them across agents", async () => {
    const items = [40, 10, 20, 30, 5].map((size, i) => ({ ref: `onetap:${i}`, title: "Dev", description: "😀".repeat(size) }));
    const dir = join(tmp, "chunks");
    const { out, code } = await cli("chunk", "--batch", file("batch.json", { items }), "-o", dir, "--size", "1", "--agents", "2");
    expect(code).toBe(0);
    const { agents } = JSON.parse(out);
    expect(agents.map((a: { chunks: string[] }) => a.chunks)).toEqual([
      ["chunk_000.txt", "chunk_001.txt", "chunk_004.txt"], ["chunk_002.txt", "chunk_003.txt"],
    ]);
    const manifest = readJsonFile(join(dir, "manifest.json"));
    expect(manifest.chunks[0]).toMatchObject({ verdicts: "v_000.json", refs: ["onetap:0"] });
    expect(manifest.chunks[0].chars - manifest.chunks[1].chars).toBe(30);
    expect(readFileSync(join(dir, "chunk_000.txt"), "utf8")).toContain("[1] onetap:0 | None | Dev\nloc=None wp=None");
  });

  it("shows the judge pay and disagreements, and says when there is no description", async () => {
    const items = [{
      ref: "onetap:1", workplace: ["REMOTE"], salary: { min: 1, max: null }, salary_hints: ["a", "b"],
      duplicates_disagree_on: { location: ["Łódź"] },
    }];
    await cli("chunk", "--batch", file("batch.json", items), "-o", tmp);
    const text = readFileSync(join(tmp, "chunk_000.txt"), "utf8");
    for (const line of [
      "wp=['REMOTE']", 'SALARY: {"min": 1, "max": null}\n', "SALARY_HINTS: a | b\n",
      'DUPLICATES_DISAGREE_ON: {"location": ["Łódź"]}\n', "(no description - verdict UNREADABLE)\n",
    ]) expect(text).toContain(line);
  });
});

describe("route", () => {
  const run = async (verdicts: unknown, ...flags: string[]) => {
    const { out, err, code } = await cli("route", file("verdicts.json", verdicts), "--batch", join(tmp, "batch.json"), ...flags);
    return { result: out ? JSON.parse(out) : null, err, code };
  };
  const updates = (result: { onetap_bulk_update_applications: { items: { vacancyId: string; status: string }[] } }) =>
    result.onetap_bulk_update_applications.items.map((i) => [i.vacancyId, i.status]);

  beforeEach(() => void file("batch.json", { items: [{ ref: "onetap:9", unreadable: "posting removed" }] }));

  it("writes final verdicts", async () => {
    const { result } = await run([
      { ref: "onetap:1", verdict: "SAVED", reason: "Fits." },
      { ref: "onetap:2", verdict: "NOT_INTERESTED", reason: "Gate 1 - Java only." },
    ]);
    expect(updates(result).map(([id]) => id)).toEqual(["1", "2"]);
    expect(result.dropped).toEqual([]);
  });

  it("does not write an unreadable onetap posting", async () => {
    // onetap's bulk_update_applications has no UNREADABLE status and rejects
    // the whole call over one such item.
    const { result, err } = await run([
      { ref: "onetap:1", verdict: "SAVED", reason: "Fits." },
      { ref: "onetap:9", verdict: "UNREADABLE" },
    ]);
    expect(updates(result)).toEqual([["1", "SAVED"]]);
    expect(result.onetap_unreadable).toEqual([{ ref: "onetap:9", reason: "posting removed" }]);
    expect(result.counts.onetap_unreadable).toBe(1);
    expect(err).toContain("onetap:9");
  });

  it("only emits statuses onetap accepts", async () => {
    const accepted = [
      "NOT_INTERESTED", "SAVED", "APPLIED", "REJECTED", "TEST_TASK", "INTERVIEW", "OFFER_MADE", "HIRED", "ARCHIVED",
    ];
    const { result } = await run(triage.FINAL_VERDICTS.map((verdict, i) => ({
      ref: `onetap:${i}`, verdict, reason: "Gate 1 - reason.",
    })));
    for (const [, status] of updates(result)) expect(accepted).toContain(status);
  });

  it("with --saved-only writes the keepers and reports the rest", async () => {
    const { result } = await run([
      { ref: "onetap:1", verdict: "SAVED", reason: "Fits." },
      { ref: "onetap:2", verdict: "NOT_INTERESTED", reason: "Gate 1 - Java only." },
      { ref: "onetap:9", verdict: "UNREADABLE" },
      { ref: "linkedin:5", verdict: "SAVED", reason: "Fits." },
      { ref: "linkedin:6", verdict: "NOT_INTERESTED", reason: "Gate 3 - on-site." },
    ], "--saved-only");
    expect(updates(result)).toEqual([["1", "SAVED"]]);
    expect(result.linkedin_actions.map((a: { action: string }) => a.action)).toEqual(["save"]);
    expect(result.linkedin_create_custom_vacancy).toHaveLength(1);
    expect(result.withheld).toMatchObject([
      { vacancyId: "2", status: "NOT_INTERESTED" }, { linkedin_job_id: "6", status: "NOT_INTERESTED" },
    ]);
    // onetap has no UNREADABLE status in any mode: it is reported, never written.
    expect(result.onetap_unreadable).toMatchObject([{ ref: "onetap:9" }]);
    expect(result.counts.linkedin_dismissals).toBe(0);
  });

  it("without --saved-only withholds nothing", async () => {
    const { result } = await run([{ ref: "onetap:2", verdict: "NOT_INTERESTED", reason: "Gate 1 - Java only." }]);
    expect(result).not.toHaveProperty("withheld");
    expect(updates(result)).toHaveLength(1);
  });

  it("never writes undecided and unknown verdicts", async () => {
    const { result, err } = await run([
      { ref: "onetap:1", verdict: "UNDECIDED", question: "Is hybrid in Gdansk ok?" },
      { ref: "onetap:2", verdict: "MAYBE", reason: "Unsure." },
      { ref: "linkedin:3", verdict: null, reason: "Unsure." },
    ]);
    expect(updates(result)).toEqual([]);
    expect(result.linkedin_create_custom_vacancy).toEqual([]);
    expect(result).not.toHaveProperty("ledger_pending");
    expect(result.undecided).toMatchObject([{ ref: "onetap:1" }]);
    expect(result.dropped.map((d: { ref: string }) => d.ref)).toEqual(["onetap:2", "linkedin:3"]);
    expect(err).toContain("onetap:2 ('MAYBE'), linkedin:3 (None)");
  });

  it.each(["", "   ", "PLACEHOLDER", "tbd", "TODO: check", "undecided for now", "not a verdict"])(
    "is stopped by the note %j", async (note) => {
      const { result, code } = await run([
        { ref: "onetap:1", verdict: "SAVED", reason: "Fits." },
        { ref: "onetap:2", verdict: "NOT_INTERESTED", reason: note },
      ]);
      expect(code).toContain("onetap:2");
      expect(result).toBeNull();
    },
  );

  it("is not stopped by a word that only contains a marker", async () => {
    const { result } = await run([{ ref: "onetap:1", verdict: "NOT_INTERESTED", reason: "Gate 1 - Todoist API stack." }]);
    expect(updates(result)).toHaveLength(1);
  });

  it("takes only one source with --only, and refuses a source it does not know", async () => {
    const verdicts = [
      { ref: "onetap:1", verdict: "SAVED", reason: "Fits." }, { ref: "linkedin:2", verdict: "SAVED", reason: "Fits." },
    ];
    const { result } = await run(verdicts, "--only", "linkedin");
    expect(updates(result)).toEqual([]);
    expect(result.counts).toMatchObject({ skipped_other_sources: 1, linkedin_saves: 1 });
    expect((await run([{ ref: "indeed:1", verdict: "SAVED", reason: "Fits." }])).code).toBe("unknown source in ref 'indeed:1'");
  });

  describe("to LinkedIn", () => {
    const VERDICTS = [
      { ref: "linkedin:5", verdict: "SAVED", reason: "Fits.", keywords: ["React"] },
      { ref: "linkedin:6", verdict: "NOT_INTERESTED", reason: "Gate 3 - on-site." },
      { ref: "linkedin:7", verdict: "UNREADABLE", reason: "Gone." },
    ];
    let calls: { script: string; args: string[]; input: { job_id: string; action?: string; linkedin_action?: string }[] }[];
    beforeEach(() => {
      calls = [];
      triage.io.runScript = (script, args, input) => {
        const items = JSON.parse(input);
        calls.push({ script: basename(script), args, input: items });
        const results = items.map((i: { job_id: string; action: string }) => ({ ...i, ok: i.job_id === "5" }));
        return { code: script.includes("actions") ? 1 : 0, out: JSON.stringify({ results }), err: "" };
      };
    });

    it("sends nothing and writes no ledger unless asked", async () => {
      const { result, err } = await run(VERDICTS);
      expect(calls).toEqual([]);
      expect(result.ledger_pending).toHaveLength(3);
      expect(result.linkedin_create_custom_vacancy).toMatchObject([
        { link: "https://www.linkedin.com/jobs/view/5", notes: "Source: LinkedIn 5. Fits.", keywords: ["React"] },
      ]);
      expect(err).toContain("1 LinkedIn calls NOT sent");
      expect(err).toContain("1 dismissals withheld");
    });

    it("says to record the saved output only after calls really went out", async () => {
      expect((await run(VERDICTS, "--apply-linkedin")).err).toContain("linkedin.mts record <file>");
      expect((await run(VERDICTS, "--apply-linkedin", "--dry-run")).err).toContain("pass --write-ledger");
    });

    it("saves the keepers and leaves the rejections alone", async () => {
      const { result, err } = await run(VERDICTS, "--apply-linkedin", "--write-ledger");
      expect(calls.map((c) => [c.script, c.args])).toEqual([
        ["linkedin-actions.mts", ["apply", "-"]], ["linkedin.mts", ["record"]],
      ]);
      expect(calls[0]?.input).toEqual([{ job_id: "5", verdict: "SAVED", action: "save" }]);
      expect(result.counts.linkedin_dismissals_withheld).toBe(1);
      expect(result.ledger_written).toBe(true);
      expect(err).not.toContain("some LinkedIn actions failed");
    });

    it("dismisses only when told to, and records only what LinkedIn accepted", async () => {
      const { err } = await run(VERDICTS, "--apply-linkedin", "--dismiss-rejections", "--dry-run", "--write-ledger");
      expect(err).toContain("some LinkedIn actions failed");
      expect(calls[0]?.args).toEqual(["--dry-run", "apply", "-"]);
      expect(calls[0]?.input.map((a) => a.action)).toEqual(["save", "dismiss"]);
      expect(calls[1]?.input.map((r) => r.linkedin_action)).toEqual(["save", undefined, undefined]);
    });

    it("keeps what LinkedIn accepted when the batch stopped half-way, and writes the ledger", async () => {
      const recorded: { job_id: string; linkedin_action?: string }[] = [];
      triage.io.runScript = (script, _, input) => {
        if (!script.includes("actions")) {
          recorded.push(...JSON.parse(input));
          return { code: 0, out: "", err: "" };
        }
        const stopped = { job_id: "8", action: "save", reason: "LinkedIn refused the session (HTTP 401)", not_sent: [{ job_id: "9", action: "save" }] };
        return { code: 1, out: JSON.stringify({ results: [{ job_id: "5", action: "save", ok: true }], stopped }), err: "" };
      };
      const saves = ["5", "8", "9"].map((id) => ({ ref: `linkedin:${id}`, verdict: "SAVED", reason: "Fits." }));
      const { result, err, code } = await run(
        [...saves, { ref: "onetap:1", verdict: "SAVED", reason: "Fits." }], "--apply-linkedin", "--write-ledger",
      );
      expect(code).toBe(0);
      expect(recorded.map((r) => [r.job_id, r.linkedin_action])).toEqual([["5", "save"], ["8", undefined], ["9", undefined]]);
      expect(result.ledger_written).toBe(true);
      expect(updates(result)).toEqual([["1", "SAVED"]]);
      expect(err).toContain("stopped at the save of job 8");
      expect(err).toContain("1 more LinkedIn calls were not sent");
      expect(err).toContain("HTTP 401");
    });

    it("records no action for a write with an unknown outcome, and names the job", async () => {
      const recorded: { job_id: string; linkedin_action?: string }[] = [];
      triage.io.runScript = (script, _, input) => {
        if (!script.includes("actions")) {
          recorded.push(...JSON.parse(input));
          return { code: 0, out: "", err: "" };
        }
        return { code: 1, out: JSON.stringify({ results: [{ job_id: "5", action: "save", unknown: "http 502" }] }), err: "" };
      };
      const { err } = await run(VERDICTS, "--apply-linkedin", "--write-ledger");
      expect(recorded.find((r) => r.job_id === "5")).not.toHaveProperty("linkedin_action");
      expect(err).toContain("unknown outcome: 5");
      expect(err).not.toContain("some LinkedIn actions failed");
    });

    it("stops when an action script answers with no JSON, or the ledger is not written", async () => {
      triage.io.runScript = () => ({ code: 1, out: "", err: "no session" });
      expect((await run(VERDICTS, "--apply-linkedin")).code).toBe("linkedin actions failed:\n\nno session");
      expect((await run(VERDICTS, "--write-ledger")).code).toBe("ledger write failed:\nno session");
    });

    it("really writes the ledger through the reader script", async () => {
      triage.io.runScript = REAL_IO.runScript;
      mkdirSync(join(tmp, "linkedin"));
      const { result, err } = await run(VERDICTS, "--write-ledger");
      expect(result.ledger_written).toBe(true);
      expect(err).toContain("ledger: +3 new, 0 updated, 3 total\n");
      expect(Object.keys(readJsonFile(join(tmp, "linkedin", "ledger.json")).jobs)).toEqual(["5", "6", "7"]);
    });
  });
});

describe("gateways", () => {
  const JOBLEADS = {
    id: "jl", title: "Dev", companyName: "Acme",
    applyTarget: { url: "https://www.jobleads.com/pl/job/x", kind: "source" },
  };
  const DIRECT = { id: "dr", title: "Dev", companyName: "Acme", applyTarget: { url: "https://acme.example/apply", kind: "direct" } };
  const batch = async (...vacancies: object[]) => {
    const out = join(tmp, "batch.json");
    expect((await cli("batch", "--onetap", file("onetap.json", { vacancies }), "-o", out)).code).toBe(0);
    return readJsonFile(out);
  };
  const route = async (...flags: string[]) => {
    const verdicts = file("v.json", [{ ref: "onetap:dr", verdict: "SAVED", reason: "Fits." }]);
    return JSON.parse((await cli("route", verdicts, "--batch", join(tmp, "batch.json"), ...flags)).out);
  };

  it.each([
    ["https://www.JobLeads.com/pl/job/x?y=1", "jobleads.com"],
    ["https://jobleads.com:8443/a", "jobleads.com"],
    ["jobleads.com/a", "jobleads.com"],
    ["https://de.jobleads.com/a", "de.jobleads.com"],
    ["https://user:pw@jobleads.com/a", "jobleads.com"],
    ["mailto:jobs@acme.example", "acme.example"],
    ["", null], [null, null], ["http://[bad", null],
  ])("read the host of %j", (url, host) => {
    expect(triage.hostOf(url)).toBe(host);
  });

  it("list jobleads in the shipped file", () => {
    expect(triage.loadGateways().map((g) => g.host)).toContain("jobleads.com");
  });

  it.each(["not json", '{"host": "x"}', '[{"host": "x", "action": "skip"}]'])("stop the run on a broken file: %s", (text) => {
    expect(() => triage.loadGateways(file("g.json", text))).toThrow("g.json");
  });

  it("need the apply target, whose absence is tolerated", () => {
    expect(triage.normaliseOnetap([JOBLEADS])).toMatchObject([
      { apply_url: "https://www.jobleads.com/pl/job/x", apply_kind: "source" },
    ]);
    expect(triage.normaliseOnetap([{ id: "old" }])[0]?.apply_url).toBeUndefined();
  });

  it("match a subdomain, but not a lookalike", () => {
    const gateways = triage.loadGateways();
    expect(triage.gatewayFor({ apply_url: "https://de.jobleads.com/x" }, gateways)).not.toBeNull();
    expect(triage.gatewayFor({ apply_url: "https://notjobleads.com/x" }, gateways)).toBeNull();
  });

  it("are moved aside in a batch, and the direct copy is kept", async () => {
    const result = await batch(JOBLEADS, DIRECT, { id: "old" });
    expect(result.items.map((i: { source_id: string }) => i.source_id)).toEqual(["dr", "old"]);
    expect(result.items[1].apply_url).toBeNull();
    expect(result.to_judge).toBe(2);
    expect(result.gateway_skipped).toMatchObject([{ ref: "onetap:jl", gateway: "jobleads.com", host: "jobleads.com" }]);
  });

  it("are archived by route, with a note", async () => {
    await batch(JOBLEADS, DIRECT);
    const result = await route();
    expect(result.onetap_bulk_update_applications.items).toMatchObject([
      { vacancyId: "dr", status: "SAVED" },
      { vacancyId: "jl", status: "ARCHIVED", notes: expect.stringContaining("gateway: jobleads.com, skipped by policy") },
    ]);
    expect(result.counts.gateway_archived).toBe(1);
  });

  it("are withheld from a save-only run", async () => {
    await batch(JOBLEADS, DIRECT);
    const result = await route("--saved-only");
    expect(result.onetap_bulk_update_applications.items).toMatchObject([{ vacancyId: "dr", status: "SAVED" }]);
    expect(result.withheld).toMatchObject([{ vacancyId: "jl", status: "ARCHIVED" }]);
    expect(result.counts.gateway_archived).toBe(0);
  });
});

describe("report", () => {
  let real: string;
  beforeEach(() => {
    real = join(tmp, "real-data");
    mkdirSync(real);
    symlinkSync(real, join(tmp, "data"));
    vi.stubEnv(dataDir.ENV_VAR, join(tmp, "data"));
  });
  const write = async (text: string) => {
    const { out, code } = await cli("report", file("report.md", text));
    expect(code).toBe(0);
    return out.trim().replace("report written to ", "");
  };

  it("writes through the real path and numbers a second run", async () => {
    const first = await write("# Run 1");
    const second = await write("# Run 2");
    expect(first.startsWith(realpathSync(real))).toBe(true);
    expect(basename(first)).toMatch(/^\d{4}-\d{2}-\d{2}-vacancies\.md$/);
    expect(basename(second)).toMatch(/^\d{4}-\d{2}-\d{2}-vacancies-2\.md$/);
    expect(readFileSync(second, "utf8")).toBe("# Run 2\n");
  });

  it("is refused when empty", async () => {
    expect(await refusal("report", file("report.md", "  \n"))).toBe("refusing to write an empty report");
  });
});

describe("sources", () => {
  it("each have a normaliser", () => {
    expect(new Set(triage.SOURCES)).toEqual(new Set(["linkedin", "onetap"]));
  });

  it("say what is recorded and whether there is a session, without showing it", async () => {
    vi.stubEnv("LINKEDIN_COOKIE", undefined);
    mkdirSync(join(tmp, "linkedin"));
    file("linkedin/ledger.json", { jobs: { 1: {}, 2: {} } });
    const { linkedin } = JSON.parse((await cli("sources")).out);
    expect(linkedin.already_judged).toBe("linkedin/ledger.json (2 recorded)");
    expect(linkedin.session).toContain("MISSING");
    file("linkedin/session.json", { li_at: "fake-secret" });
    const { out } = await cli("sources");
    expect(JSON.parse(out).linkedin.session).toBe("present");
    expect(out).not.toContain("fake-secret");
  });
});

describe("batch --linkedin with no path", () => {
  // It reads the snapshot of the last collect.
  it("reads the collect snapshot", async () => {
    mkdirSync(join(tmp, "cache", "linkedin-collect"), { recursive: true });
    file("cache/linkedin-collect/linkedin.json", {
      jobs: [{ job_id: "7", ok: true, title: "Dev", company: "Acme", description: "x" }],
    });
    const out = join(tmp, "batch.json");
    expect((await cli("batch", "--linkedin", "-o", out)).code).toBe(0);
    expect(readJsonFile(out).items).toMatchObject([{ ref: "linkedin:7" }]);
  });

  it("points at collect-status when there is no snapshot", async () => {
    expect(await refusal("batch", "--linkedin")).toContain("collect-status");
  });
});

describe("collect", () => {
  it("passes on to the LinkedIn collect, and collect-status reports it", async () => {
    expect((await cli("collect", "--source", "onetap")).code).toBe(2);
    // No filters file: the LinkedIn collect itself refuses.
    expect(await refusal("collect", "--source", "linkedin", "--foreground", "--since-days", "2")).toContain("no filters file");
    const { out } = await cli("collect-status", "--json");
    expect(JSON.parse(out)).toMatchObject({ state: "none", next: [{ command: "node .claude/skills/job-triage/triage.mts collect --source linkedin" }] });
  });
});
