import { afterAll, beforeAll, describe, it } from "vitest";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { makeDataDir } from "./helpers.mjs";

const data = makeDataDir();
afterAll(() => data.cleanup());

const RUN = "2026-12-08-saved";
const put = (rel, text) => {
  mkdirSync(dirname(data.path(rel)), { recursive: true });
  writeFileSync(data.path(rel), text);
};
const app = (vacancyId, title) => ({
  status: "SAVED",
  vacancyId,
  vacancy: { title, companyName: `Co ${vacancyId}`, link: `https://onetap.work/job/${vacancyId}/` },
});

beforeAll(() => {
  // Applied in this run: OneTap.Work no longer holds it as SAVED.
  put(`runs/${RUN}/Acme_cmvac1/answers.md`, "# answers\n");
  // Parked on a question.
  put(`runs/${RUN}/Beta_cmvac2/pending.md`, "# Beta — Engineer (cmvac2)\n\nBlocker: question\n\n- \"Notice period?\" Options: immediately / 1 month\n");
  // Had a resume and a band, never reached.
  put(`runs/${RUN}/Gamma_cmvac3/salary.json`, "{}");
  put("saved.json", JSON.stringify({ total: 2, applications: [app("cmvac2", "Engineer"), app("cmvac3", "Developer")] }));
});

const run = (...args) => data.run("remaining.mjs", "--run", RUN, "--saved", data.path("saved.json"), ...args);

describe("remaining.mjs", () => {
  it("lists what the run did not apply to, with the parked one's questions, and counts the rest", () => {
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Applied or settled: 1\. Parked: 1\. Not reached: 1\./);
    assert.match(r.stdout, /Co cmvac2 — Engineer \(cmvac2\) — https:\/\/onetap\.work\/job\/cmvac2\/\n {2}Blocker: question\n {2}- "Notice period\?" Options: immediately \/ 1 month/);
    assert.match(r.stdout, /Co cmvac3 — Developer \(cmvac3\) — https:\/\/onetap\.work\/job\/cmvac3\/\n {2}• not reached in this run/);
    assert.doesNotMatch(r.stdout, /cmvac1/, "an applied vacancy is counted, not listed");
    assert.doesNotMatch(r.stdout, /# Beta/, "the pending.md heading is not repeated");
  });

  it("writes remaining.md only when asked", () => {
    const file = data.path(`runs/${RUN}/remaining.md`);
    run();
    assert.equal(existsSync(file), false);
    const r = run("--write");
    assert.equal(readFileSync(file, "utf8"), r.stdout);
  });

  it("refuses an unknown run and an incomplete SAVED queue", () => {
    const unknown = data.run("remaining.mjs", "--run", "2026-01-01-none", "--saved", data.path("saved.json"));
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /no run folder/);
    put("short.json", JSON.stringify({ total: 3, applications: [app("cmvac2", "Engineer")] }));
    const short = data.run("remaining.mjs", "--run", RUN, "--saved", data.path("short.json"));
    assert.equal(short.status, 1);
    assert.match(short.stderr, /incomplete SAVED queue/);
  });
});
