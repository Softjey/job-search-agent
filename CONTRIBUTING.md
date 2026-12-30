# Contributing

Thanks for helping. A few rules keep this repo safe to share:

- **No personal data, ever** — not in code, skills, ATS notes, tests or fixtures. Use
  the fake person in `fixtures/test-profile/` (tests) and the fictional candidate in
  `fixtures/persona/` (evals), and placeholders like `123456789` or `<config.resumeFileName>`.
  A quirk goes in `lib/ats/<host>.md` as "the rate field
  rejects non-integers", never as one person's answer.
- Skills and scripts live in `.claude/skills/`; `.agents/skills/` holds symlinks. A new
  skill needs its symlink in the same commit.
- Commits follow Conventional Commits.

## Checks

```sh
pnpm install                             # once: one workspace, one lockfile
pnpm typecheck && pnpm -r test           # scripts and autofill unit tests
cd apps/autofill && pnpm check           # typecheck, lint, format, vitest
pnpm --filter career-profile typecheck   # the skills rating app
```

`pnpm --filter @applier/e2e e2e` runs the Playwright suite and needs a browser. CI runs
`pnpm typecheck`, the rating app's typecheck and `pnpm -r test`.

Agent evals (`evals/run.sh`, see `evals/README.md`) are not part of CI. After changing a
skill, re-run the evals it touches. The triage mocks are generated from
`fixtures/persona/inputs/`: change the fixture, then run `node evals/build-mocks.mts`.

## Changing the code

### Skill text

`SKILL.md` is loaded whole and re-read on every turn of a run, so each kilobyte in it is paid for
hundreds of times. It holds what every run needs. A part that only some runs reach (an account
wall, a captcha, LinkedIn) goes in the skill's `reference/<topic>.md`; `SKILL.md` keeps the hard
rule and the trigger that says when to read the file. `tests/skill-layout.test.mts` checks that
every reference file is named by its skill and exists.

A skill's `SKILL.md` says how to *run* it. This section says what to keep in mind when you
*change* one. Each rule is here because breaking it once cost something.

### Skills are modules

- **Shared code lives in `lib/`.** A script, library or note that a second skill or an app
  needs moves there, with its tests. An app depends on it as `@job-search/lib`. One that a single skill uses stays in its folder.
- **Name a skill, don't point into it.** "Use the `applications-check` skill", not a path to
  one of its files. `tests/skill-boundaries.test.mts` enforces this. `setup` and
  `migrate-data` are exempt: setting up and checking the other skills is their job.
- **Secrets.** A script reads a secret from the environment first, then from a git-ignored
  `.env.local`: in the skill's folder, or in `data/` when it belongs to the candidate (the
  ElevenLabs key). `SKILL.md` says never to print it or write it anywhere else. A committed `.env.example` (in the skill's
  folder, or in `templates/data-repo/`) lists the names and where to get them.

### Scripts do the repeatable work

A step that runs the same way for every vacancy (fetch, parse, compare, list) belongs in a
script, not in the agent's reasoning: a script costs no tokens per vacancy and gives the same
answer on every run. The agent keeps the judgment: verdicts, answers, what to submit. A script
is a lookup, like `skills.mts`, never a decision-maker.

- Save a large MCP response to a file and let a script read it, rather than reading it in the
  conversation (`parked.mts --saved`, `remaining.mts --saved`, `triage.mts batch`,
  `check.mts companies`).
- During a run, a one-off helper goes in the session's scratch directory, never in `data/` or
  this repo.
- A helper written a second time, or one every run would need, is named in the end-of-run
  report as a proposed script: what it reads, what it prints, which step it replaces. Adding
  it here is its own change, with tests in the skill's `tests/`, stdlib only.

### TypeScript (`.mts`)

New scripts are TypeScript that Node runs directly, with no build step.

- **`.mts`, never `.ts`.** A `.ts` file is an ES module or not depending on the nearest
  `package.json`, and skill scripts also run from copies without ours.
- **Node strips the types and does not check them.** `pnpm typecheck` does. Only syntax that
  can be stripped works: no `enum`, `namespace` or parameter properties.
- Relative imports carry the extension: `import { x } from "./linkedin.mts"`.

### Triage (`job-triage`, `applications-check`)

- **The scripts stay stdlib-only, and their tests need no network and no `data/`.** The
  triage runs on any machine with a bare Node.
- **A new source is a `normalise*` function and a `route` branch in `triage.mts`, nothing
  else.** A source changes how a vacancy is fetched and how its verdict is written back;
  `criteria.md` and `gates.md` decide in every case, so the judging never forks per source.
- **Keep reading and writing a source in separate modules** (`lib/linkedin.mts` reads with no
  login, `linkedin-actions.mts` writes with a session). A collection run must never fail
  because a login expired.
- **Never parallelise writes to LinkedIn.** Save and dismiss stay one call at a time with
  their pause: a burst of writes is what puts the account at risk.
- **The duplicate thresholds in `lib/check/similarity.mts` (0.85, 0.50, 0.35)
  are measured.** The measurements are in the comments above them and in
  `applications-check/SKILL.md`.
  Re-measure on real batches before changing one; a test pins the values so a change is
  deliberate. A wrong merge is the expensive mistake: the candidate never learns the
  vacancy existed.
- **Do not re-add LinkedIn's `f_WT`, `f_E` or `f_JT` filters.** They look sensible and do
  not work on the guest endpoint; the measurements are in `sources/LINKEDIN.md`.

### Applying (`apply-to-jobs`, `lib/`)

- **Every script finds `data/` through `lib/data-dir.mts`**, and every script that
  matches a question against `qa[]` uses `lib/qa-match.mts`. One path and one
  matcher, so the extension, the scripts and the agent never disagree about an answer.
- **`resolve-fields.mts` never guesses.** A field is `resolved` only from a structured
  profile value or an `exact` `qa[]` hit. An `exact` hit is checked *before* the loose
  structural vocabulary (single words like "country"), or a recorded answer gets shadowed.
- **Label vocabulary lives in `lib/field-labels.mts` (English) and the user's
  `apply-config.json` (other languages)**, never in the resolver itself.
- **After touching `lib/story-themes.mts`, run `pnpm test`**: `lib/tests/story-themes.test.mts`
  is its regression test.
- **An ATS quirk goes into `lib/ats/<host>.md` in the same commit as the fix**, in English,
  identified by DOM handle rather than on-screen label. See `lib/ats/README.md`.

### Autofill (`apps/autofill`)

- **The plan server imports `resolve-fields.mts`; do not copy or fork its logic.** The
  extension and the agent must resolve a question the same way.
- **The panel fills and never submits.** Submitting is `autofill_submit`, and only after
  the user's OK.
