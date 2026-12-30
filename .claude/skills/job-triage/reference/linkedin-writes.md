# Writing to LinkedIn

#### Act on LinkedIn itself

`--apply-linkedin` bookmarks every `SAVED` job on LinkedIn itself. It leaves
the rejections alone:

```bash
# see the calls first — these are writes on a real account
node $S/triage.mts route /tmp/verdicts.checked.json --batch /tmp/batch.clustered.json \
        --apply-linkedin --dry-run

# keepers bookmarked, rejections untouched
node $S/triage.mts route /tmp/verdicts.checked.json --batch /tmp/batch.clustered.json --apply-linkedin
```

A verdict that only lives in this repo leaves the candidate's own LinkedIn feed
full of jobs already rejected, and `--dismiss-rejections` is what closes that
loop. **Never pass it unasked** — it is one write per rejection, and step 0's
third question is where the candidate answers. `route` reports how many were
held back as `linkedin_dismissals_withheld`, so the offer stays visible:

```bash
# only on an explicit yes
node $S/triage.mts route /tmp/verdicts.checked.json --batch /tmp/batch.clustered.json \
        --apply-linkedin --dismiss-rejections
```

This is the one part of the LinkedIn source that needs a **login**. Set the
session up once:

```bash
node $S/sources/linkedin-actions.mts check     # says who you are, changes nothing
```

If that fails, write `linkedin/session.json` (gitignored) from DevTools →
Application → Cookies on `linkedin.com` while logged in:

```json
{"li_at": "<li_at cookie>", "jsessionid": "ajax:<digits>"}
```

Both cookies are needed — `JSESSIONID` *is* the csrf token, so a session with
only `li_at` gets a 403. `$LINKEDIN_COOKIE` holding a whole `Cookie:` header
works too and wins over the file. The file is a credential: never print it,
never commit it.

Single jobs, outside a triage run:

```bash
A=$S/sources/linkedin-actions.mts
node $A dismiss 4443605886 4455410901   # "not interested", hides them from search
node $A undo-dismiss 4443605886         # the undo, when a verdict was wrong
node $A save 4455784336
node $A unsave 4455784336
```

**`undo-dismiss` is the repair tool.** When the candidate corrects a rejection,
undo the dismissal as well as fixing `criteria.md` and the ledger — otherwise
the job stays hidden on LinkedIn and the correction is invisible where it
matters.

Failures do not stop the run: each call is reported and the ones LinkedIn
accepted are stamped onto the ledger record as `linkedin_action`, so a failed
dismiss stays visible instead of looking done.
