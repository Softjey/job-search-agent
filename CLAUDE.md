# job-search-agent

The whole job search for one candidate, under Claude Code: triage vacancies from OneTap.Work
and LinkedIn, tailor a resume to each one kept, and apply in a real browser. The skills run as
one pipeline: `job-triage` (with `applications-check`) → `resume-blocks` → `resume-render` →
`resume-pdf` → `apply-method-triage` → `apply-to-jobs`. Each skill's `SKILL.md` says how it runs.

When the user asked for a resume, what `resume-blocks` returns is your answer, already written. Copy it from its first character and
write nothing before it: no "your resume is ready", no summary of your own. When it opens with a
core-stack warning, that warning is your first line, even when they asked for the PDF: the file path
stays where the reply has it. The warning can change whether to apply. Inside an
apply run it is only one step: carry on with the run.

## The core rule

The agent filling out an application form **never invents a fact**. If the exact answer isn't
in `profile.json` (neither in the structured fields nor in `qa[]` with enough confidence) —
stop, ask the user, record the answer via `profile-qa.mts add`, and only then continue.
Details in `.claude/skills/apply-to-jobs/SKILL.md`.

**Where answers live:** `qa[]` holds facts, standing policies and short answers; every story
(an event — project, problem, conflict, "tell us about a time") lives in `stories.json`,
whoever supplied it. An answer the user gives that tells an event is written there through
`import-stories`, never into `qa[]`. The exception is a story the user wants only for
interviews: it stays in `data/interviews/`, and applying never reads that folder.

## Code here, personal data in `data/`

**This repo contains no personal data and can be public.** Everything about the candidate lives
in a separate, private data repo at `data/` (a clone or a symlink, git-ignored).
`data/README.md` maps every file in it. **No `data/` yet → run the `setup` skill.**

- **Never put personal data in this repo** — not in code, skills, ATS notes, tests or fixtures.
- **Never add a public remote to the data repo.** Private remotes only.
- `data/linkedin/session.json` is a credential: never print or commit it (git-ignored in the
  data repo too).
- `data/credentials.json` holds real portal passwords: never print it and never commit it to
  this repo. It is tracked on purpose in the private data repo (the user's decision), which is
  why that repo never gets a public remote.
- Only the user edits `skills.csv`, `CV_Base.html` and `resume-config.json`; skills only read them.
- Skills name data files by literal path (`data/profile.json`); scripts reach it through
  `lib/data-dir.mts`. Search it with an explicit `data/`:
  `grep -r X .` does not follow the symlink.

## Skills are modules

What a skill needs is in its own folder, in `lib/` (shared code and the ATS notes) or in
`data/`. One skill names another to use it and never reaches into its folder.

A script reads a secret from the environment first, then from a git-ignored `.env.local`: in
the skill's folder, or in `data/` when it belongs to the candidate. The `.env.example` beside
it lists the names and where to get them. Never print a value or write it anywhere else.

## Interviews

Read `data/interviews/README.md` before creating or changing anything in `data/interviews/`:
it holds the folder structure and the file formats. The skills: `interview-prep` before a call,
`transcribe-interview` and then `interview-review` after it.

## OneTap.Work

The OneTap.Work MCP is the source of vacancies and SAVED applications, and where every verdict
and final status is written. It is the single source of truth for what has been applied to —
this system keeps no separate application ledger. `vacancy.link` is the only field shown to the
user. `vacancy.applyTarget { url, kind }` is where the application is really submitted: used for
navigation and gateway skipping, never shown. `applyLink` is internal, never used.

## Browser

`.claude/skills/apply-to-jobs/browser/README.md` names the browser capabilities the apply run
needs and the tools that provide them. `SKILL.md` names capabilities and that file names tools:
a browser-specific detail belongs there, never in the phases.

## Changing the code

Before changing a skill, a script or `apps/`, read `CONTRIBUTING.md` (§ Changing the code):
it holds the rules that are easy to break from inside one file. Checks: `pnpm typecheck`
and `pnpm test` at the root.
