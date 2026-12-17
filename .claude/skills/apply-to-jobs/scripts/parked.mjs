#!/usr/bin/env node
// Lists the vacancies earlier runs parked: every data/runs/<run-id>/<Company>_<vacancyId>/pending.md,
// newest run per vacancy, grouped by what the user has to do. Read-only.
//
//   parked.mjs [--saved <file>]... [--json]
//
// --saved  a saved get_my_applications({status: "SAVED"}) response (repeat it for each page).
//          With it, a parked vacancy that is still SAVED is "open" and gets its title and link;
//          one that is not SAVED any more is "closed": OneTap.Work settled it, nothing to do.
//          Without it, every parked vacancy is "unchecked". OneTap.Work decides status, never this.
//
// Exit 0 on a report, 1 on a usage error, an incomplete SAVED queue or no data repo.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { requireDataDir } from "./lib/data-dir.mjs";

// What the user has to do, in the order the report shows it. A pending.md names it on a
// `Blocker: <kind>` line; an older one without that line is matched on these phrases, which can
// name several. "question" is the fallback for one that matches none.
export const BLOCKERS = [
  ["account", /\bsign[ -]?in\b|\blog[ -]?in\b|\baccount\b|\bpassword\b|session expired/i],
  ["captcha", /captcha|not a robot/i],
  ["consent", /\bconsent\b|\bi agree\b|\backnowledge\b/i],
  ["upload", /\bupload\b|\battach\b/i],
  ["salary", /\b(under|below) the floor\b|apply at (this|that) money/i],
];
export const FALLBACK = "question";
const KINDS = [...BLOCKERS.map(([kind]) => kind), FALLBACK];

export function blockersOf(text) {
  const declared = /^\s*blocker:\s*([a-z]+)/im.exec(text)?.[1]?.toLowerCase();
  if (KINDS.includes(declared)) return [declared];
  const kinds = BLOCKERS.filter(([, re]) => re.test(text)).map(([kind]) => kind);
  return kinds.length ? kinds : [FALLBACK];
}

// "<Company>_<vacancyId>": the id is after the last underscore. The company stays the folder's
// slug: a hyphen in it may be a space or part of the name.
export function parseVacancyDir(name) {
  const cut = name.lastIndexOf("_");
  if (cut <= 0 || cut === name.length - 1) return null;
  return { company: name.slice(0, cut), vacancyId: name.slice(cut + 1) };
}

// Run ids start with their date; two runs on one day are told apart by when the file was written.
const runDate = (runId) => /^\d{4}-\d{2}-\d{2}/.exec(runId)?.[0] ?? runId;

const isDir = (p) => existsSync(p) && statSync(p).isDirectory();

export function collectParked(dataDir) {
  const runsDir = join(dataDir, "runs");
  if (!isDir(runsDir)) return [];
  const found = [];
  for (const runId of readdirSync(runsDir).sort()) {
    const runDir = join(runsDir, runId);
    if (!isDir(runDir)) continue;
    for (const name of readdirSync(runDir)) {
      const pending = join(runDir, name, "pending.md");
      const parsed = parseVacancyDir(name);
      if (!parsed || !existsSync(pending)) continue;
      found.push({
        ...parsed,
        runId,
        pending: `runs/${runId}/${name}/pending.md`,
        hasForm: existsSync(join(runDir, name, "form.json")),
        blockers: blockersOf(readFileSync(pending, "utf8")),
        mtime: statSync(pending).mtimeMs,
      });
    }
  }
  // Newest run wins: the later date, then the later file on the same day.
  found.sort((a, b) => runDate(a.runId).localeCompare(runDate(b.runId)) || a.mtime - b.mtime || a.runId.localeCompare(b.runId));
  const byVacancy = new Map();
  for (const item of found) {
    const earlier = byVacancy.get(item.vacancyId);
    const earlierRuns = earlier ? [...earlier.earlierRuns, earlier.runId] : [];
    byVacancy.set(item.vacancyId, { ...item, earlierRuns });
  }
  return [...byVacancy.values()].map(({ mtime, ...rest }) => rest);
}

// Pages of a get_my_applications response, or bare `applications` arrays. A missing page would
// turn a still-SAVED vacancy into a settled one, so fewer applications than `total` is refused.
export function savedIndex(responses) {
  const index = new Map();
  const seen = new Set();
  let total = 0;
  for (const response of responses) {
    const apps = Array.isArray(response) ? response : response?.applications;
    if (!Array.isArray(apps)) throw new Error("not a get_my_applications response");
    if (Number.isInteger(response?.total)) total = Math.max(total, response.total);
    for (const app of apps) {
      seen.add(app?.id ?? app?.vacancyId);
      if (app?.status === "SAVED" && app.vacancyId) index.set(app.vacancyId, app.vacancy ?? {});
    }
  }
  if (seen.size < total) {
    throw new Error(`incomplete SAVED queue: ${seen.size} of ${total} applications; pass every page`);
  }
  return index;
}

export function withStatus(parked, saved) {
  return parked.map((item) => {
    if (!saved) return { ...item, state: "unchecked" };
    const vacancy = saved.get(item.vacancyId);
    if (!vacancy) return { ...item, state: "closed" };
    return {
      ...item,
      state: "open",
      company: vacancy.companyName ?? item.company,
      title: vacancy.title ?? null,
      link: vacancy.link ?? null,
    };
  });
}

function render(items, checked) {
  if (!items.length) return "No parked vacancies in data/runs/.";
  const line = (i) => {
    const name = [i.company, i.title].filter(Boolean).join(" — ");
    const extra = [i.hasForm ? "form.json" : null, i.earlierRuns.length ? `also parked in ${i.earlierRuns.join(", ")}` : null]
      .filter(Boolean)
      .join("; ");
    return `  ${name} (${i.vacancyId})${i.link ? ` — ${i.link}` : ""}\n    ${i.pending}${extra ? ` [${extra}]` : ""}`;
  };
  const out = [];
  const active = items.filter((i) => i.state !== "closed");
  const closed = items.filter((i) => i.state === "closed");
  const heading = checked ? "Still SAVED" : "Parked (not checked against OneTap.Work)";
  out.push(`${heading}: ${active.length}`);
  for (const kind of KINDS) {
    const group = active.filter((i) => i.blockers[0] === kind);
    if (group.length) out.push(`${kind} (${group.length})`, ...group.map(line));
  }
  if (closed.length) {
    out.push(`No longer SAVED, nothing to do: ${closed.length}`, ...closed.map(line));
  }
  return out.join("\n");
}

function main(argv) {
  const savedFiles = [];
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") json = true;
    else if (argv[i] === "--saved" && argv[i + 1]) savedFiles.push(argv[++i]);
    else {
      console.error(`unknown argument: ${argv[i]}\nusage: parked.mjs [--saved <file>]... [--json]`);
      return 1;
    }
  }
  let saved = null;
  if (savedFiles.length) {
    try {
      saved = savedIndex(savedFiles.map((f) => JSON.parse(readFileSync(f, "utf8"))));
    } catch (err) {
      console.error(`--saved: ${err.message}`);
      return 1;
    }
  }
  let dataDir;
  try {
    dataDir = requireDataDir();
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  const items = withStatus(collectParked(dataDir), saved);
  console.log(json ? JSON.stringify(items, null, 2) : render(items, saved !== null));
  return 0;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
