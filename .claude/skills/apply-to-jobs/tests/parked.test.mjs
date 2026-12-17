import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { SCRIPTS, makeDataDir } from "./helpers.mjs";

const data = makeDataDir();
afterAll(() => data.cleanup());

const put = (rel, text, when) => {
  const file = data.path(rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (when) utimesSync(file, when, when);
};

const saved = (...ids) => ({
  total: ids.length,
  applications: ids.map((vacancyId) => ({
    status: "SAVED",
    vacancyId,
    vacancy: { title: `Role ${vacancyId}`, companyName: `Company ${vacancyId}`, link: `https://onetap.work/job/${vacancyId}/` },
  })),
});

const parked = (...args) => {
  const r = data.run("parked.mjs", ...args, "--json");
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const byId = (items) => Object.fromEntries(items.map((i) => [i.vacancyId, i]));

beforeAll(() => {
  // Parked twice: an unanswered question first, a sign-in wall in the later run.
  put("runs/2026-11-10-saved/Acme-Corp_cmvac1/pending.md", "Question: open to a mixed contract? still unanswered.\n");
  put("runs/2026-11-12-saved/Acme-Corp_cmvac1/pending.md", "The portal asks to sign in to an account before upload.\n");
  put("runs/2026-11-12-saved/Acme-Corp_cmvac1/form.json", "{}");
  // Parked once, on a picture CAPTCHA, with the Blocker line; the CV upload is done, not a blocker.
  put("runs/2026-11-12-saved/Beta_cmvac2/pending.md", "# Beta\n\nBlocker: captcha\n\nPictures to solve. The CV is uploaded and attached.\n");
  // Parked twice on one day: the slug sorts the other way round, the file time decides.
  put("runs/2026-11-13-saved/Eps-Co_cmvac5/pending.md", "Blocker: consent\n", new Date("2026-11-13T08:00:00Z"));
  put("runs/2026-11-13-onetap-rest/Eps-Co_cmvac5/pending.md", "Blocker: upload\n", new Date("2026-11-13T16:00:00Z"));
  // Parked, then settled in OneTap.Work (not in the SAVED list below).
  put("runs/2026-11-11-batch/Gamma_cmvac3/pending.md", "Salary under the floor: apply at that money?\n");
  // Not parked: applied cleanly, no pending.md.
  put("runs/2026-11-12-saved/Delta_cmvac4/answers.md", "# answers\n");
  // Not a vacancy folder and a run-level file: both ignored.
  put("runs/2026-11-12-saved/pending.md", "run-level notes\n");
  put("runs/2026-11-12-saved/notes/pending.md", "no vacancy id in this folder name\n");
  put("saved.json", JSON.stringify(saved("cmvac1", "cmvac2", "cmvac9")));
});

describe("parked.mjs", () => {
  it("lists every vacancy with a pending.md once, and nothing else", () => {
    const ids = parked().map((i) => i.vacancyId).sort();
    assert.deepEqual(ids, ["cmvac1", "cmvac2", "cmvac3", "cmvac5"]);
  });

  it("keeps the newest run for a vacancy parked twice and names the earlier one", () => {
    const acme = byId(parked()).cmvac1;
    assert.equal(acme.runId, "2026-11-12-saved");
    assert.equal(acme.pending, "runs/2026-11-12-saved/Acme-Corp_cmvac1/pending.md");
    assert.deepEqual(acme.earlierRuns, ["2026-11-10-saved"]);
    assert.deepEqual(acme.blockers, ["account", "upload"]);
    assert.equal(acme.company, "Acme-Corp", "the folder slug, a hyphen is not guessed");
    assert.equal(acme.hasForm, true);
  });

  it("on one day, the later file wins whatever the run's name", () => {
    const eps = byId(parked()).cmvac5;
    assert.equal(eps.runId, "2026-11-13-onetap-rest");
    assert.deepEqual(eps.blockers, ["upload"]);
    assert.deepEqual(eps.earlierRuns, ["2026-11-13-saved"]);
  });

  it("a Blocker line names the blocker; an older pending.md is matched on its words", () => {
    const items = byId(parked());
    assert.deepEqual(items.cmvac2.blockers, ["captcha"], "uploaded and attached are done, not blockers");
    assert.deepEqual(items.cmvac3.blockers, ["salary"]);
    assert.equal(items.cmvac2.hasForm, false);
  });

  it("without --saved, checks nothing against OneTap.Work", () => {
    assert.ok(parked().every((i) => i.state === "unchecked"));
  });

  it("with --saved, a SAVED vacancy is open with its link and the rest are closed", () => {
    const items = byId(parked("--saved", data.path("saved.json")));
    assert.equal(items.cmvac1.state, "open");
    assert.equal(items.cmvac1.link, "https://onetap.work/job/cmvac1/");
    assert.equal(items.cmvac1.company, "Company cmvac1", "OneTap.Work's company name beats the slug");
    assert.equal(items.cmvac2.state, "open");
    assert.equal(items.cmvac3.state, "closed");
    assert.equal(items.cmvac9, undefined, "a SAVED vacancy that was never parked is not listed");
  });

  it("joins several pages of the SAVED queue", () => {
    put("page1.json", JSON.stringify({ ...saved("cmvac1"), total: 2 }));
    put("page2.json", JSON.stringify({ ...saved("cmvac3"), total: 2 }));
    const items = byId(parked("--saved", data.path("page1.json"), "--saved", data.path("page2.json")));
    assert.equal(items.cmvac1.state, "open");
    assert.equal(items.cmvac2.state, "closed");
    assert.equal(items.cmvac3.state, "open");
  });

  it("refuses a SAVED queue with a page missing, rather than call its vacancies settled", () => {
    const r = data.run("parked.mjs", "--saved", data.path("page1.json"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /incomplete SAVED queue: 1 of 2/);
  });

  it("says the list was checked even when every parked vacancy is settled", () => {
    put("none.json", JSON.stringify(saved()));
    const r = data.run("parked.mjs", "--saved", data.path("none.json"));
    assert.match(r.stdout, /Still SAVED: 0/);
    assert.doesNotMatch(r.stdout, /not checked/);
  });

  it("the text report groups open vacancies by blocker and lists closed ones apart", () => {
    const r = data.run("parked.mjs", "--saved", data.path("saved.json"));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Still SAVED: 2/);
    assert.match(r.stdout, /account \(1\)\n {2}Company cmvac1 — Role cmvac1 \(cmvac1\)/);
    assert.match(r.stdout, /captcha \(1\)/);
    assert.match(r.stdout, /also parked in 2026-11-10-saved/);
    assert.match(r.stdout, /No longer SAVED, nothing to do: 2\n {2}Gamma \(cmvac3\)/);
  });

  it("refuses a file that is not a get_my_applications response", () => {
    put("bad.json", JSON.stringify({ vacancies: [] }));
    const r = data.run("parked.mjs", "--saved", data.path("bad.json"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not a get_my_applications response/);
  });

  it("without a data repo, says how to make one instead of crashing", () => {
    const gone = spawnSync(process.execPath, [join(SCRIPTS, "parked.mjs")], {
      env: { ...process.env, APPLIER_DATA_DIR: data.path("does-not-exist") },
      encoding: "utf8",
    });
    assert.equal(gone.status, 1);
    assert.match(gone.stderr, /No data repo found/);
    assert.doesNotMatch(gone.stderr, /\n\s+at /, "no stack trace");
  });

  it("an empty data repo has nothing parked", () => {
    const empty = makeDataDir();
    try {
      const r = empty.run("parked.mjs");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /No parked vacancies/);
    } finally {
      empty.cleanup();
    }
  });
});
