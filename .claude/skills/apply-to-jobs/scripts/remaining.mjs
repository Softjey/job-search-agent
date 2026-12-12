#!/usr/bin/env node
// The end-of-run list for one run: every vacancy with a folder in data/runs/<run-id>/ that
// OneTap.Work still holds as SAVED, so not applied to. A parked one carries its pending.md;
// one without a pending.md was not reached. Settled ones (applied, closed) are only counted.
//
//   remaining.mjs --run <run-id> --saved <file>... [--write]
//
// --saved  the SAVED queue saved to a file after the run's last status write, every page.
// --write  also writes the list to data/runs/<run-id>/remaining.md.
//
// A vacancy that left the queue before it got a folder (a duplicate skipped in Phase 1 step 4)
// is not here: add its offer to the list yourself.
//
// Exit 0, 1 on a usage error, an unknown run or an incomplete SAVED queue.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { requireDataDir } from "./lib/data-dir.mjs";
import { blockersOf, parseVacancyDir, savedIndex } from "./parked.mjs";

export function remaining(dataDir, runId, saved) {
  const runDir = join(dataDir, "runs", runId);
  if (!existsSync(runDir) || !statSync(runDir).isDirectory()) throw new Error(`no run folder runs/${runId}`);
  const items = [];
  let settled = 0;
  for (const name of readdirSync(runDir).sort()) {
    const parsed = parseVacancyDir(name);
    if (!parsed || !statSync(join(runDir, name)).isDirectory()) continue;
    const vacancy = saved.get(parsed.vacancyId);
    if (!vacancy) {
      settled++;
      continue;
    }
    const pendingPath = join(runDir, name, "pending.md");
    const pending = existsSync(pendingPath) ? readFileSync(pendingPath, "utf8") : null;
    items.push({
      vacancyId: parsed.vacancyId,
      company: vacancy.companyName ?? parsed.company,
      title: vacancy.title ?? null,
      link: vacancy.link ?? null,
      state: pending === null ? "not-reached" : "parked",
      blocker: pending === null ? null : blockersOf(pending)[0],
      // The body of pending.md, without its heading and Blocker line: what the user has to do.
      todo: pending === null ? [] : pending.split("\n").filter((l) => l.trim() && !/^\s*#|^\s*blocker:/i.test(l)),
    });
  }
  return { runId, settled, items };
}

export function toMarkdown({ runId, settled, items }) {
  const parked = items.filter((i) => i.state === "parked");
  const unreached = items.filter((i) => i.state === "not-reached");
  const out = [
    `# Remaining — ${runId}`,
    "",
    `Applied or settled: ${settled}. Parked: ${parked.length}. Not reached: ${unreached.length}.`,
  ];
  for (const i of items) {
    out.push("", `${[i.company, i.title].filter(Boolean).join(" — ")} (${i.vacancyId})${i.link ? ` — ${i.link}` : ""}`);
    if (i.state === "parked") out.push(`  Blocker: ${i.blocker}`, ...i.todo.map((l) => `  ${l.trim()}`));
    else out.push("  • not reached in this run: it is still SAVED and goes into the next run's queue");
  }
  return `${out.join("\n")}\n`;
}

function main(argv) {
  const savedFiles = [];
  let run = null;
  let write = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--write") write = true;
    else if (argv[i] === "--run" && argv[i + 1]) run = argv[++i];
    else if (argv[i] === "--saved" && argv[i + 1]) savedFiles.push(argv[++i]);
    else return usage(`unknown argument: ${argv[i]}`);
  }
  if (!run || !savedFiles.length) return usage("--run and --saved are required");
  try {
    const dataDir = requireDataDir();
    const saved = savedIndex(savedFiles.map((f) => JSON.parse(readFileSync(f, "utf8"))));
    const markdown = toMarkdown(remaining(dataDir, run, saved));
    if (write) writeFileSync(join(dataDir, "runs", run, "remaining.md"), markdown);
    process.stdout.write(markdown);
    return 0;
  } catch (err) {
    console.error(err.message);
    return 1;
  }
}

function usage(msg) {
  console.error(`${msg}\nusage: remaining.mjs --run <run-id> --saved <file>... [--write]`);
  return 1;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
