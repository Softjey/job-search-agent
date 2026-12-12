#!/usr/bin/env node
// Prints the note for update_application_status(APPLIED): the five lines SKILL.md (Phase 4
// step 9) asks for, built from the run folder, so it is the same shape on every vacancy.
//
//   applied-note.mjs --dir runs/<run-id>/<Company>_<vacancyId> --ats "<ATS>" --signal "<success text>"
//                    --resume "<out-folder name>" (--quote <salary-quote --json file> | --salary "<line>")
//                    [--caveat "<one line>"] [--date YYYY-MM-DD] [--json]
//
// --quote   the saved output of salary-quote.mjs --json; its `note` is the salary line.
// --salary  the line itself, for "not asked on the form" or a figure the user approved.
// A below-floor quote is refused without --salary: the user decides that figure, not the script.
//
// Exit 0 with the note on stdout, 1 when answers.md is missing, the note is over OneTap.Work's
// 1000-character cap, or an argument is wrong.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { requireDataDir } from "./lib/data-dir.mjs";

export const NOTE_CAP = 1000;
const EVIDENCE = ["answers.md", "filled-form.gif", "submitted.gif"];
const sentence = (s) => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);
const today = () => new Date().toISOString().slice(0, 10);

export function buildNote(dataDir, opts) {
  const dir = opts.dir.replace(/\/+$/, "");
  if (!/^runs\/[^/]+\/[^/]+_[^/]+$/.test(dir)) throw new Error(`--dir must be runs/<run-id>/<Company>_<vacancyId>, got: ${opts.dir}`);
  const abs = join(dataDir, dir);
  if (!existsSync(join(abs, "answers.md"))) throw new Error(`no answers.md in ${dir}: write the answer sheet before the note`);

  let salary = opts.salary;
  if (!salary) {
    const quote = JSON.parse(readFileSync(opts.quote, "utf8"));
    if (typeof quote.note !== "string") throw new Error("--quote is not salary-quote.mjs --json output");
    if (quote.belowFloor) throw new Error("the quote is below the floor: pass the figure the user approved with --salary");
    salary = quote.note;
  }

  const date = opts.date ?? today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`--date must be YYYY-MM-DD, got: ${date}`);
  const evidence = EVIDENCE.filter((f) => existsSync(join(abs, f)));
  const described = evidence.map((f) => (f === "answers.md" ? "answers.md (every question and answer)" : f));
  const lines = [
    `Applied ${date} via ${opts.ats} — "${opts.signal.trim()}".`,
    `Resume: ${sentence(opts.resume)}`,
    sentence(salary),
    `Details: ${dir}/ — ${described.join(", ")}.`,
  ];
  if (opts.caveat) lines.push(sentence(opts.caveat));
  const note = lines.join("\n");
  if (note.length > NOTE_CAP) {
    throw new Error(`the note is ${note.length} characters, over the ${NOTE_CAP} cap: shorten the caveat or the signal; the rest belongs in answers.md`);
  }
  return { note, length: note.length, missing: EVIDENCE.filter((f) => !evidence.includes(f)) };
}

const FLAGS = ["dir", "ats", "signal", "resume", "quote", "salary", "caveat", "date"];

function main(argv) {
  const opts = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "");
    if (key === "json") json = true;
    else if (FLAGS.includes(key) && argv[i + 1] !== undefined) opts[key] = argv[++i];
    else return usage(`unknown argument: ${argv[i]}`);
  }
  const missing = ["dir", "ats", "signal", "resume"].filter((k) => !opts[k]);
  if (missing.length) return usage(`missing --${missing.join(", --")}`);
  if (!opts.quote === !opts.salary) return usage("pass exactly one of --quote and --salary");
  try {
    const result = buildNote(requireDataDir(), opts);
    console.log(json ? JSON.stringify(result, null, 2) : result.note);
    if (result.missing.length) console.error(`note: not in the folder: ${result.missing.join(", ")}`);
    return 0;
  } catch (err) {
    console.error(err.message);
    return 1;
  }
}

function usage(msg) {
  console.error(
    `${msg}\nusage: applied-note.mjs --dir runs/<run-id>/<Company>_<vacancyId> --ats <ATS> --signal <text> ` +
      `--resume <out-folder> (--quote <file> | --salary <line>) [--caveat <line>] [--date YYYY-MM-DD] [--json]`,
  );
  return 1;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
