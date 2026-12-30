# End of a run

### End-of-run action list

After the last vacancy has been worked — not before — give the user one list,
**grouped by vacancy**, of everything that needs them. For each parked vacancy:

```
<Company> — <role> (<vacancyId>) — <vacancy.link>
  • <question as the form words it> — <what you need: a fact, a choice, yes/no>
  • <manual step, e.g. "the CAPTCHA asks for pictures — solve it and press Submit in the open tab" / "the portal rejected the generated password twice — set one yourself">
  • <salary: band X from <source>, floor Y — apply at that money? yes/no>
  • <duplicate check: its question, or "set NOT_INTERESTED: duplicate of <record>? yes/no">
```

Keep it to actions and questions; no narration. Put the applied/parked/dead
counts and the run folder above the list. The link is the vacancy's OneTap.Work
`link`, verbatim, so the user can open it without searching.

**Every vacancy the run did not apply to is on the list** — parked ones, and the
ones never reached (the queue was cut short, a limit was hit, the user stopped the
run), each with why and what happens next. Write the same list to
`data/runs/<run-id>/remaining.md`, so the user never has to ask which vacancies are
still open: save the SAVED queue again after the run's last status write and run
`node $REMAINING --run <run-id> --saved <file> --write`. It lists every vacancy with a
folder in the run that is still SAVED, with its `pending.md`, and counts the rest.
A vacancy that left the queue before it had a folder (a duplicate `skip` from Phase 1
step 4) is not in it: add its offer yourself. Each parked vacancy keeps its own `pending.md`: that is what the next run's
`$PARKED` finds, so copy it nowhere else.

**Every question to the user goes through `AskUserQuestion`, never as prose** —
parked vacancies, the salary floor, the start-of-run choices, approval pauses. If they
don't fit in one call, ask in several calls until all are asked. Options are the real
answers prepared in advance (§ Parking a vacancy), recommended first.

Once the user answers, record it where
§ "Where an answer from the user is recorded" says — facts with `node $PROFILE_QA add ...`,
stories in `data/stories.json` — and resume the parked vacancies.

### End of run

Summarize, with reasons: applied; still `SAVED` because something blocks them
and what the user has to do; and closed as `ARCHIVED` because the posting
was gone — name those explicitly, they are the ones the user never sees again.
Say where the per-vacancy record is (`data/runs/<run-id>/<Company>_<vacancyId>/` —
`answers.md` and `filled-form.gif`) and name any vacancy whose answer sheet or
capture is missing or incomplete.
List the figure quoted for each application and where its band came from, list
every new `qa[]` entry and alias learned, and add any newly discovered ATS
quirk to `$ATS_REGISTRY` — a quirk left in a run log gets rediscovered the
expensive way. Name any helper you wrote more than once this run as a proposed
script (`CONTRIBUTING.md` § Scripts do the repeatable work).
