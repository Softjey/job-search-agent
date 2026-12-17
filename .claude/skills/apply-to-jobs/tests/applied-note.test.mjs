import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCRIPTS, makeDataDir } from "./helpers.mjs";
import { localDate } from "../scripts/applied-note.mjs";

const data = makeDataDir();
afterAll(() => data.cleanup());

const DIR = "runs/2026-12-08-saved/Acme_cmvac1";
const LOW = "runs/2026-12-08-saved/Low_cmvac3";
const NOQUOTE = "runs/2026-12-08-saved/Gamma_cmvac4";
const base = ["--dir", DIR, "--ats", "Greenhouse", "--signal", "Thank you for applying!", "--resume", "Acme_cmvac1-Frontend-Engineer", "--date", "2026-12-08"];
const note = (...args) => data.run("applied-note.mjs", ...base, ...args);

beforeAll(() => {
  for (const d of [DIR, LOW, NOQUOTE]) {
    mkdirSync(data.path(d), { recursive: true });
    writeFileSync(data.path(`${d}/answers.md`), "| field | answer |\n");
  }
  writeFileSync(data.path(`${DIR}/submitted.gif`), "GIF89a");
  // A real salary-quote --json output, so the note uses the script's own line.
  const q = data.run("salary-quote.mjs", "--min=28000", "--max=32000", "--currency=PLN", "--period=month", "--basis=b2b-net", "--source=vacancy salary field", "--json");
  assert.equal(q.status, 0, q.stderr);
  writeFileSync(data.path(`${DIR}/quote.json`), q.stdout);
  writeFileSync(data.path(`${LOW}/quote.json`), JSON.stringify({ note: "Desired salary: NOT SUBMITTED", belowFloor: true }));
});

describe("applied-note.mjs", () => {
  it("writes the five lines in order, with the salary line from the folder's quote.json", () => {
    const r = note();
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.length, 4, "four lines without a caveat");
    assert.equal(lines[0], 'Applied 2026-12-08 via Greenhouse — "Thank you for applying!".');
    assert.equal(lines[1], "Resume: Acme_cmvac1-Frontend-Engineer.");
    assert.match(lines[2], /^Desired salary: [\d,]+ PLN\/month net B2B \(band-above-baseline; band: 28,000-32,000 .*source: vacancy salary field\)\.$/);
    assert.equal(lines[3], `Details: ${DIR}/ — answers.md (every question and answer), submitted.gif.`);
  });

  it("names only the evidence that is in the folder, and says what is missing", () => {
    const r = note("--salary", "Desired salary: not asked on the form");
    assert.doesNotMatch(r.stdout, /filled-form\.gif/);
    assert.match(r.stderr, /not in the folder: filled-form\.gif/);
    assert.match(r.stdout, /Desired salary: not asked on the form\.\n/);
  });

  it("adds a caveat as the last line", () => {
    const r = note("--salary", "Desired salary: not asked on the form.", "--caveat", "Posting asks 5+ years; profile has 3");
    assert.equal(r.stdout.trim().split("\n").at(-1), "Posting asks 5+ years; profile has 3.");
  });

  it("refuses without answers.md, since the note points at it", () => {
    mkdirSync(data.path("runs/2026-12-08-saved/Beta_cmvac2"), { recursive: true });
    const r = data.run("applied-note.mjs", ...base.slice(2), "--dir", "runs/2026-12-08-saved/Beta_cmvac2", "--salary", "x");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no answers\.md/);
  });

  it("refuses a below-floor quote: that figure is the user's to approve", () => {
    const r = data.run("applied-note.mjs", ...base.slice(2), "--dir", LOW);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /below the floor/);
  });

  it("refuses a note over OneTap.Work's 1000-character cap", () => {
    const r = note("--salary", "Desired salary: not asked on the form", "--caveat", "x".repeat(900));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /over the 1000 cap/);
  });

  it("refuses without quote.json or --salary, naming the folder it looked in", () => {
    const r = data.run("applied-note.mjs", ...base.slice(2), "--dir", NOQUOTE);
    assert.equal(r.status, 1);
    assert.match(r.stderr, new RegExp(`no quote\\.json in ${NOQUOTE}`));
  });

  it("finds quote.json whichever folder it runs from", () => {
    const r = spawnSync(process.execPath, [join(SCRIPTS, "applied-note.mjs"), ...base], {
      cwd: "/",
      env: { ...process.env, APPLIER_DATA_DIR: data.dir },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Desired salary: [\d,]+ PLN/);
  });

  it("no longer takes a quote path", () => {
    assert.equal(note("--quote", "quote.json").status, 1);
  });

  it("dates the note by the local calendar, not UTC", () => {
    const tz = process.env.TZ;
    process.env.TZ = "Europe/Warsaw";
    try {
      // 00:30 on 17 December in Warsaw is still 16 December in UTC.
      assert.equal(localDate(new Date("2026-12-16T23:30:00Z")), "2026-12-17");
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
});
