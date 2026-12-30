// End-to-end checks of the CLI scripts against the fake person in fixtures/test-profile/.
// Each script runs as a subprocess with $APPLIER_DATA_DIR pointing at a temp copy, so
// nothing here can touch a real data repo.

import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeDataDir } from "./helpers.mts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, "../../../../fixtures/test-profile");
const { dir: data, run } = makeDataDir();

interface Field {
  label: "Email" | "Favourite colour of your first car";
  status: string;
  value?: string;
}

test("salary-quote: a band above the baseline is quoted", () => {
  const r = run("salary-quote.mts", "--min=40000", "--max=45000", "--currency=PLN", "--period=month", "--basis=b2b-net");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Quote\s+44,000 PLN\/month net B2B/);
});

test("salary-quote: a quote under the floor exits 3", () => {
  const r = run("salary-quote.mts", "--min=10000", "--max=12000", "--currency=PLN", "--period=month", "--basis=b2b-net");
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /BELOW FLOOR/);
});

test("salary-quote: an unknown argument fails loudly", () => {
  assert.equal(run("salary-quote.mts", "nope").status, 1);
});

test("profile-qa: list reads the qa bank", () => {
  const r = run("profile-qa.mts", "list");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /authorized to work/i);
});

test("resolve-fields: a structured field resolves from the profile, an unknown one does not", () => {
  const form = join(data, "form.json");
  writeFileSync(
    form,
    JSON.stringify({
      host: "jobs.example.invalid",
      path: "/apply",
      fields: [
        { label: "Email", kind: "text", key: "email", required: true },
        { label: "Favourite colour of your first car", kind: "text", key: "q1", required: true },
      ],
    }),
  );
  const r = run("resolve-fields.mts", form, "--json");
  assert.equal(r.status, 0, r.stderr);
  const [report] = JSON.parse(r.stdout);
  const byLabel = Object.fromEntries((report.fields as Field[]).map((f) => [f.label, f])) as Record<Field["label"], Field>;
  assert.equal(byLabel["Email"].status, "resolved");
  assert.equal(byLabel["Email"].value, "test.candidate@example.invalid");
  assert.notEqual(byLabel["Favourite colour of your first car"].status, "resolved");
});

test("check-resume: reports an unconfigured resume as unusable", () => {
  const r = run("check-resume.mts");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /no resume configured/);
});

test("check-resume: counts a build that is not sorted by status yet", () => {
  const original = readFileSync(join(data, "apply-config.json"), "utf8");
  const repo = join(data, "resume-repo");
  mkdirSync(join(repo, "out", "Acme_1-Dev"), { recursive: true });
  writeFileSync(join(repo, "out", "Acme_1-Dev", "CV.pdf"), "pdf");
  writeFileSync(join(data, "apply-config.json"), JSON.stringify({ ...JSON.parse(original), paths: { resumeRepo: repo } }));
  const r = run("check-resume.mts");
  writeFileSync(join(data, "apply-config.json"), original);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /1 finished PDF\(s\).*Acme_1-Dev/);
});

test("check-server: reports a stopped server and says how to start it", () => {
  // port 1 is never listening, so this cannot hit a real running server
  const r = run("check-server.mts", "--port=1");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /NOT running/);
  assert.match(r.stdout, /pnpm dev:server/);
});

test("preflight: flags a resumeRepo that no longer exists and a stopped server, with the fix", () => {
  const original = readFileSync(join(data, "apply-config.json"), "utf8");
  const cfg = JSON.parse(original);
  cfg.paths = { resumeRepo: "/nonexistent/old-checkout/data" };
  writeFileSync(join(data, "apply-config.json"), JSON.stringify(cfg));
  const r = run("preflight.mts", "--port=1", "--no-mcp");
  writeFileSync(join(data, "apply-config.json"), original);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAIL paths\.resumeRepo does not exist/);
  assert.match(r.stdout, /FAIL plan server is not running/);
  assert.match(r.stdout, /pnpm dev:server/);
});

test("init-data-repo: --resume-file fills paths.baseResume and refuses a non-pdf", () => {
  const target = join(mkdtempSync(join(tmpdir(), "applier-init-")), "data");
  const bad = run("init-data-repo.mts", `--dir=${target}`, "--no-git", "--no-link", `--resume-file=${join(data, "form.json")}`);
  assert.equal(bad.status, 1);

  const pdf = join(data, "me.pdf");
  writeFileSync(pdf, "%PDF-1.4");
  const ok = run("init-data-repo.mts", `--dir=${target}`, "--no-git", "--no-link", `--resume-file=${pdf}`);
  assert.equal(ok.status, 0, ok.stderr);
  const cfg = JSON.parse(readFileSync(join(target, "apply-config.json"), "utf8"));
  assert.equal(cfg.paths.baseResume, pdf);
});
