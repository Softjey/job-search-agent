import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { makeDataDir } from "./helpers.mjs";

const data = makeDataDir();
afterAll(() => data.cleanup());

const DIR = "runs/2026-12-08-saved/Acme_cmvac1";
const base = ["--dir", DIR, "--ats", "Greenhouse", "--signal", "Thank you for applying!", "--resume", "Acme_cmvac1-Frontend-Engineer", "--date", "2026-12-08"];
const note = (...args) => data.run("applied-note.mjs", ...base, ...args);

beforeAll(() => {
  mkdirSync(data.path(DIR), { recursive: true });
  writeFileSync(data.path(`${DIR}/answers.md`), "| field | answer |\n");
  writeFileSync(data.path(`${DIR}/submitted.gif`), "GIF89a");
  // A real salary-quote --json output, so the note uses the script's own line.
  const q = data.run("salary-quote.mjs", "--min=28000", "--max=32000", "--currency=PLN", "--period=month", "--basis=b2b-net", "--source=vacancy salary field", "--json");
  assert.equal(q.status, 0, q.stderr);
  writeFileSync(data.path("quote.json"), q.stdout);
  writeFileSync(data.path("low.json"), JSON.stringify({ note: "Desired salary: NOT SUBMITTED", belowFloor: true }));
});

describe("applied-note.mjs", () => {
  it("writes the five lines in order, with salary-quote's own salary line", () => {
    const r = note("--quote", data.path("quote.json"));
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
    const r = note("--quote", data.path("low.json"));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /below the floor/);
  });

  it("refuses a note over OneTap.Work's 1000-character cap", () => {
    const r = note("--salary", "Desired salary: not asked on the form", "--caveat", "x".repeat(900));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /over the 1000 cap/);
  });

  it("wants exactly one of --quote and --salary", () => {
    assert.equal(note().status, 1);
    assert.equal(note("--quote", data.path("quote.json"), "--salary", "x").status, 1);
  });
});
