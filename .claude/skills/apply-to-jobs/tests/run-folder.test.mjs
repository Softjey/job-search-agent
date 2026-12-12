import { afterAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { makeDataDir } from "./helpers.mjs";

const data = makeDataDir();
afterAll(() => data.cleanup());

// The fake person's apply-config.json names the copy; read it rather than repeat it here.
const fileName = data.read("apply-config.json").resumeFileName ?? "CV.pdf";
mkdirSync(data.path("out/Acme_cmvac1-Frontend"), { recursive: true });
const tailored = data.path("out/Acme_cmvac1-Frontend/cv.pdf");
const other = data.path("out/other.pdf");
writeFileSync(tailored, "%PDF-1.4 tailored for cmvac1");
writeFileSync(other, "%PDF-1.4 another resume");

const prepare = (...args) => data.run("run-folder.mjs", "--run", "2026-12-08-saved", ...args, "--json");

describe("run-folder.mjs", () => {
  it("without --cv makes the folder a later step fills, and names it the same way", () => {
    const r = prepare("--company", "Acme Labs", "--vacancy", "cmvac1");
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.action, "folder");
    assert.equal(out.dir, "runs/2026-12-08-saved/Acme-Labs_cmvac1");
    assert.ok(existsSync(data.path(out.dir)));
    assert.equal(r.stderr, "", "no resume, no warning about one");
  });

  it("makes <Company>_<vacancyId> and copies the resume under the configured name", () => {
    const r = prepare("--company", "Acme Labs", "--vacancy", "cmvac1", "--cv", tailored);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.action, "copied");
    assert.equal(out.cv, `runs/2026-12-08-saved/Acme-Labs_cmvac1/${fileName}`);
    assert.equal(readFileSync(data.path(out.cv), "utf8"), "%PDF-1.4 tailored for cmvac1");
    assert.equal(out.cvNamesVacancy, true);
  });

  it("the same resume again changes nothing", () => {
    const r = prepare("--company", "Acme Labs", "--vacancy", "cmvac1", "--cv", tailored);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).action, "unchanged");
  });

  it("refuses a different resume where one is already copied, and keeps the first", () => {
    const r = prepare("--company", "Acme Labs", "--vacancy", "cmvac1", "--cv", other);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /a different resume is already at/);
    const kept = readFileSync(data.path(`runs/2026-12-08-saved/Acme-Labs_cmvac1/${fileName}`), "utf8");
    assert.equal(kept, "%PDF-1.4 tailored for cmvac1");
  });

  it("warns when the resume path does not name the vacancy", () => {
    const r = prepare("--company", "Beta", "--vacancy", "cmvac2", "--cv", other);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).cvNamesVacancy, false);
    assert.match(r.stderr, /does not name cmvac2/);
  });

  it("keeps the underscore for the separator only", () => {
    const r = prepare("--company", "Foo_Bar / Baz", "--vacancy", "cmvac3", "--cv", other);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).dir, "runs/2026-12-08-saved/Foo-Bar-Baz_cmvac3");
  });

  it("refuses what is not a PDF, a bad run id and a bad vacancy id, and makes no folder", () => {
    writeFileSync(data.path("notes.txt"), "not a pdf");
    const notPdf = prepare("--company", "Gamma", "--vacancy", "cmvac4", "--cv", data.path("notes.txt"));
    assert.equal(notPdf.status, 1);
    assert.match(notPdf.stderr, /not an existing \.pdf/);
    const badRun = data.run("run-folder.mjs", "--run", "saved", "--company", "Gamma", "--vacancy", "cmvac4", "--cv", tailored);
    assert.equal(badRun.status, 1);
    assert.match(badRun.stderr, /--run must be/);
    const badId = prepare("--company", "Gamma", "--vacancy", "../x", "--cv", tailored);
    assert.equal(badId.status, 1);
    assert.ok(!existsSync(data.path("runs/2026-12-08-saved/Gamma_cmvac4")));
  });
});
