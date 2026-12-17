#!/usr/bin/env node
// Makes one vacancy's run folder and copies its resume in under the name a recruiter sees.
//
//   run-folder.mjs --run <run-id> --company "<Company>" --vacancy <vacancyId> [--cv <pdf>] [--json]
//
// Without --cv it only makes the folder and prints its path, so every step of a run writes to
// the same folder (salary.json before the resume exists, for one).
//
// The folder is data/runs/<run-id>/<Company>_<vacancyId>/ and the copy is named
// apply-config.json's resumeFileName (CV.pdf without it). Every copy has that one name, so a
// different PDF already in the folder is refused, never overwritten: delete it first if the
// new one is right. The same PDF again changes nothing.
//
// Exit 0 copied or unchanged, 1 on a usage error, a missing PDF or a different PDF in place.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { requireDataDir } from "./lib/data-dir.mjs";

export const RUN_ID = /^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9-]*$/;

// "<Company>_<vacancyId>": spaces become hyphens; the underscore is the separator, so it goes.
export function vacancyDirName(company, vacancyId) {
  const slug = company.trim().replace(/[\\/:*?"<>|_]+/g, " ").trim().replace(/\s+/g, "-");
  if (!slug) throw new Error("--company is empty once cleaned");
  if (!/^[A-Za-z0-9]+$/.test(vacancyId)) throw new Error(`--vacancy is not a vacancy id: ${vacancyId}`);
  return `${slug}_${vacancyId}`;
}

export function prepare(dataDir, { run, company, vacancy, cv }) {
  if (!RUN_ID.test(run)) throw new Error(`--run must be <YYYY-MM-DD>-<slug>, got: ${run}`);
  if (cv === undefined) {
    const dirName = vacancyDirName(company, vacancy);
    mkdirSync(join(dataDir, "runs", run, dirName), { recursive: true });
    return { dir: `runs/${run}/${dirName}`, cv: null, action: "folder", cvNamesVacancy: null };
  }
  if (!/\.pdf$/i.test(cv) || !existsSync(cv) || !statSync(cv).isFile()) {
    throw new Error(`--cv is not an existing .pdf: ${cv}`);
  }
  const cfgPath = join(dataDir, "apply-config.json");
  const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
  const fileName = cfg.resumeFileName || "CV.pdf";
  const dirName = vacancyDirName(company, vacancy);
  const dir = join(dataDir, "runs", run, dirName);
  const dest = join(dir, fileName);
  const source = readFileSync(cv);

  let action = "copied";
  if (existsSync(dest)) {
    if (!readFileSync(dest).equals(source)) {
      throw new Error(`a different resume is already at runs/${run}/${dirName}/${fileName}; delete it first if this one is right`);
    }
    action = "unchanged";
  } else {
    mkdirSync(dir, { recursive: true });
    copyFileSync(cv, dest);
  }
  return {
    dir: `runs/${run}/${dirName}`,
    cv: `runs/${run}/${dirName}/${fileName}`,
    action,
    // A tailored resume lives in a folder named after its vacancy; the base resume does not.
    cvNamesVacancy: resolve(cv).includes(vacancy),
  };
}

function main(argv) {
  const args = {};
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "");
    if (key === "json") json = true;
    else if (["run", "company", "vacancy", "cv"].includes(key) && argv[i + 1] !== undefined) args[key] = argv[++i];
    else return usage(`unknown argument: ${argv[i]}`);
  }
  const missing = ["run", "company", "vacancy"].filter((k) => !args[k]);
  if (missing.length) return usage(`missing --${missing.join(", --")}`);
  try {
    const result = prepare(requireDataDir(), args);
    if (json) console.log(JSON.stringify(result, null, 2));
    else console.log(`${result.action}: ${result.cv ?? result.dir}`);
    if (result.cvNamesVacancy === false) {
      console.error(`note: the resume path does not name ${args.vacancy}; fine for the base resume, check it otherwise`);
    }
    return 0;
  } catch (err) {
    console.error(err.message);
    return 1;
  }
}

function usage(msg) {
  console.error(`${msg}\nusage: run-folder.mjs --run <run-id> --company "<Company>" --vacancy <vacancyId> [--cv <pdf>] [--json]`);
  return 1;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exit(main(process.argv.slice(2)));
