# Contributing

Thanks for helping. A few rules keep this repo safe to share:

- **No personal data, ever** — not in code, skills, ATS notes, tests or fixtures. Use
  the fake person in `apps/autofill/fixtures/` (tests) and the fictional candidate in
  `fixtures/persona/` (evals), and placeholders like `123456789` or `<config.resumeFileName>`.
  A quirk goes in `.claude/skills/apply-to-jobs/ats/<host>.md` as "the rate field
  rejects non-integers", never as one person's answer.
- Skills and scripts live in `.claude/skills/`; `.agents/skills/` holds symlinks. A new
  skill needs its symlink in the same commit.
- Commits follow Conventional Commits.

## Checks

```sh
pnpm install && pnpm test                   # skill scripts: .claude/skills/*/tests/
uv run pytest                               # Python skills: job-triage, applications-check, tests/
cd apps/autofill && pnpm install && pnpm check   # typecheck, lint, format, vitest
```

`pnpm --filter @applier/e2e test` runs the Playwright suite and needs a browser. CI runs
`pnpm test` and `uv run pytest`.

Agent evals (`evals/run.sh`, see `evals/README.md`) are not part of CI. After changing a
skill, re-run the evals it touches. The triage mocks are generated from
`fixtures/persona/inputs/`: change the fixture, then run `python3 evals/build_mocks.py`.

## Changing the code

A skill's `SKILL.md` says how to *run* it. This section says what to keep in mind when you
*change* one. Each rule is here because breaking it once cost something.

### Scripts do the repeatable work

A step that runs the same way for every vacancy (fetch, parse, compare, list) belongs in a
script, not in the agent's reasoning: a script costs no tokens per vacancy and gives the same
answer on every run. The agent keeps the judgment: verdicts, answers, what to submit. A script
is a lookup, like `skills.mjs`, never a decision-maker.

- Save a large MCP response to a file and let a script read it, rather than reading it in the
  conversation (`parked.mjs --saved`, `remaining.mjs --saved`, `triage.py batch`,
  `check.py companies`).
- During a run, a one-off helper goes in the session's scratch directory, never in `data/` or
  this repo.
- A helper written a second time, or one every run would need, is named in the end-of-run
  report as a proposed script: what it reads, what it prints, which step it replaces. Adding
  it here is its own change, with tests in the skill's `tests/`, stdlib only.

### Triage (`job-triage`, `applications-check`)

- **The scripts stay stdlib-only, and their tests need no network and no `data/`.** The
  triage runs on any machine with a bare Python; tests run through `uv`.
- **A new source is a `normalise_*` function and a `route` branch in `triage.py`, nothing
  else.** A source changes how a vacancy is fetched and how its verdict is written back;
  `criteria.md` and `gates.md` decide in every case, so the judging never forks per source.
- **Keep reading and writing a source in separate modules** (`linkedin.py` reads with no
  login, `linkedin_actions.py` writes with a session). A collection run must never fail
  because a login expired.
- **Never parallelise writes to LinkedIn.** Save and dismiss stay one call at a time with
  their pause: a burst of writes is what puts the account at risk.
- **The duplicate thresholds in `check.py` (0.85, 0.50, 0.35) are measured.** The
  measurements are in the comments above them and in `applications-check/SKILL.md`.
  Re-measure on real batches before changing one; a test pins the values so a change is
  deliberate. A wrong merge is the expensive mistake: the candidate never learns the
  vacancy existed.
- **Do not re-add LinkedIn's `f_WT`, `f_E` or `f_JT` filters.** They look sensible and do
  not work on the guest endpoint; the measurements are in `sources/LINKEDIN.md`.

### Applying (`apply-to-jobs/scripts`)

- **Every script finds `data/` through `scripts/lib/data-dir.mjs`**, and every script that
  matches a question against `qa[]` uses `scripts/lib/qa-match.mjs`. One path and one
  matcher, so the extension, the scripts and the agent never disagree about an answer.
- **`resolve-fields.mjs` never guesses.** A field is `resolved` only from a structured
  profile value or an `exact` `qa[]` hit. An `exact` hit is checked *before* the loose
  structural vocabulary (single words like "country"), or a recorded answer gets shadowed.
- **Label vocabulary lives in `lib/field-labels.mjs` (English) and the user's
  `apply-config.json` (other languages)**, never in the resolver itself.
- **After touching `lib/story-themes.mjs`, run `pnpm test`**: `tests/story-themes.test.mjs`
  is its regression test.
- **An ATS quirk goes into `ats/<host>.md` in the same commit as the fix**, in English,
  identified by DOM handle rather than on-screen label. See `ats/README.md`.

### Autofill (`apps/autofill`)

- **The plan server imports `resolve-fields.mjs`; do not copy or fork its logic.** The
  extension and the agent must resolve a question the same way.
- **The panel fills and never submits.** Submitting is `autofill_submit`, and only after
  the user's OK.
