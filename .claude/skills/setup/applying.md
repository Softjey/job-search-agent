# Set up applying

The resume an apply run sends, then the profile and stories it answers forms from. Run
this from `setup`.

## 1. The resume

If `paths.resumeRepo` or `paths.baseResume` in `data/apply-config.json` is already set,
keep it and go to the checks below. Otherwise ask how they send a resume, and write the
answer there:

- **Tailored per vacancy** (the default, and the only option with resumes) → set
  `paths.resumeRepo` to the absolute path of `data/`. If its resume files are still missing,
  follow [`resumes.md`](resumes.md) first. Another repo that tailors resumes works the same
  way, with its path.
- **One resume for everything** → set `paths.baseResume` to the absolute path of a finished
  PDF. It goes out untailored with every application. Check the file opens and go on to
  § 2; there is nothing else to wire.
- **Not yet** → leave both `null`. The apply run will stop and ask for a resume.

With another repo, do not assume how it works — read its `README.md` and `.claude/skills/`.
With a tailored resume, either way, establish:

1. **Where finished PDFs land.** The autofill extension lists them from
   `<resumeRepo>/out/<Company>_<vacancyId>-<Title>/<any>.pdf` and the same folders under
   `out/SAVED/`, the newest one of each vacancy. If the repo uses a
   different layout, say so to the user and either point `AUTOFILL_RESUME_OUT` at the
   right folder or adapt its output; do not guess.
2. **How to build one for a vacancy** (the command or skill that does it) — that is
   what `apply-to-jobs` Phase 1 step 5 will call. Confirm it works once on a real
   SAVED vacancy before the first run.
3. **`resumeFileName`** — the name the PDF should carry when it is uploaded
   (`data/apply-config.json`).

Then run `node .claude/skills/apply-to-jobs/scripts/check-resume.mts`; it must say
`mode: tailored` and, once one is built, find a PDF in `out/` or `out/SAVED/`. Any other paths in
`data/apply-config.json` (render scripts, base HTML) are the user's own notes for the agent,
not read by the code — record only what you actually need.

Tell the user in two lines what you found and what a run will do with their resume.

## 2. Profile and stories

Hand over to the **`profile-interview`** skill: a skeleton profile makes `apply-to-jobs`
stop on every question. Then offer **`import-stories`**: the STAR stories that essay
questions are answered from come from any material they hand over, or it interviews
them.

## Verify

```sh
node lib/profile-qa.mts list                                      # "No matching qa entries." for a new profile
node .claude/skills/apply-to-jobs/scripts/check-resume.mts        # which resume mode works
```
